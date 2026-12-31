# Botmux 深度炼化到 Dutydeck 的产品研究

完整的执行路线、ROI、架构契约、阶段计划和发布策略见 [`2026-12-31-botmux-complete-delivery-plan.md`](2026-12-31-botmux-complete-delivery-plan.md)。

日期为 2026-12-31。本文在 `docs/research/2026-12-31-botmux-rebase.md` 的复基线结论之上，继续从界面、体验、功能和交互闭环审查 Botmux，并给出 Dutydeck 的落地边界。

## 结论先行

Dutydeck 不应复制 Botmux 的 Dashboard，也不应继续尝试整仓 rebase。两套产品的运行模型、页面规模和发布链不同。可迁移的部分是几组经过验证的用户行为约束，重点包括注意力优先的任务入口、可解释的状态、稳定的待决定卡、移动端的列表到详情路径，以及从飞书消息到执行回执的完整闭环。

本轮没有新增代码。前两项有证据且范围窄的终端可靠性修复已经落在 `2b00759f` 和 `6597fe26`，并通过受影响测试、类型检查、构建和 smoke。本文把下一轮的产品切片、依赖、风险和验收方法固定下来，避免把已经具备的能力再次列为缺口。

推荐的默认顺序如下。

1. 先统一执行状态和待决定卡的用户语义，解决用户误以为任务已经开始、按钮已经生效或结果已经送达的问题。
2. 再补任务工作台的注意力、未读和定位能力，让用户能从列表直接回到飞书原话题或待处理动作。
3. 最后做看板、移动终端辅助操作、插件发现和多平台扩展。这些能力有价值，但不应先于执行安全和回执一致性。

## 研究边界和证据

### 仓库关系

Dutydeck 和 Botmux 没有共同祖先。整仓 rebase 的 dry-run 在根提交就出现 add/add 和文件类型冲突。两边分别使用 pnpm 多包 Node 工作区和 Bun 单包项目，执行账本、持久化、飞书接线和发布入口均不兼容。

本轮使用的 Botmux 工作区是本机 `master` 的快进结果 `fa19e0053`，旧指针保存在 `backup/pre-rebase-20261231`。Botmux 的远端在 2026-12-16 之后是否还有更新没有得到网络确认，属于未核实信息。

### 规模和结构

以下数字由当前工作区直接统计得到，用于说明迁移风险，不用于衡量代码质量。

| 范围 | 当前行数或规模 | 证据 |
|---|---:|---|
| Dutydeck Web 的 TypeScript、TSX 和 CSS | 65,140 行 | `find apps/web/src ... | wc -l` |
| Botmux Dashboard 的 TypeScript、TSX 和 CSS | 217,493 行 | `find src/dashboard ... | wc -l` |
| Botmux Calm Console 分支 | 10 个主题提交 | `git log master..feat/dashboard-calm-console` |
| Botmux Dashboard 功能形态 | 约 30 个页面，包含会话、群组、Agent、Skill、洞察、工作流、监控和设置 | `src/dashboard/web` 页面清单与导航实现 |
| Dutydeck 当前一级体验 | 任务工作台、待办、自动化、洞察、用量、飞书配置、终端和会话检视 | `apps/web/src/app/App.tsx` 与路由实现 |

`feat/dashboard-calm-console` 不是 Botmux 当前主线的近端分支。它相对 Botmux `master` 落后 3,262 个提交，只领先 10 个主题提交。因此本文只抽取其中经过审查的交互意图，不把该分支当作可合并基线。

### 阅读过的关键证据

Botmux 侧重点包括以下文件和测试。

- `src/dashboard/web/agent-workbench-session-list.tsx` 和 `agent-workbench-view.tsx`
- `src/dashboard/web/command-palette.tsx`、`command-palette-model.ts` 和 `command-palette-sources.ts`
- `src/dashboard/web/overview-page.tsx`、`sessions-page.tsx`、`sessions-kanban.tsx`
- `src/dashboard/web/schedules-page.tsx`、`settings-page.tsx` 和 `plugin-page.tsx`
- `src/im/lark/ask-card.ts`、`ask-card-look.ts`、`forwarded-renderer.ts`、`ingress-gap-recovery.ts` 和 `reply-card-actions.ts`
- `test/ask-card-redesign.test.ts`、`test/ask-card-shell.test.ts`、`test/web-terminal-mobile-sheets.e2e.ts` 和 `test/web-terminal-mobile-input.test.ts`

Dutydeck 侧重点包括以下文件和测试。

- `apps/web/src/app/App.tsx`、`SidebarNav.tsx`、`MobileTabBar.tsx`、`TopBar.tsx`
- `apps/web/src/sessions/SessionList.tsx`、`WorkspaceOverview.tsx`、`unread-results.ts` 和 `CommandPalette.tsx`
- `apps/web/src/inspector/*`、`apps/web/src/terminal/TerminalView.tsx` 和 `apps/web/src/settings/PluginBindingsPanel.tsx`
- `apps/server/src/lark/cards/confirm-cards.ts`、`cards/layout.ts`、`cards/status.ts`
- `apps/server/src/lark/inbox/side-question.ts`、`delivery/agent-handoff.ts` 和 `coordinator/inbound-startup.ts`
- 现有 Web、飞书、ACP、PTY、E2E 和 smoke 测试

真实飞书客户端的手机裁剪、按钮回调网络时序、推送通知和真实模型行为没有在本轮验证。涉及这些因素的结论均标记为设计目标或未核实边界。

## 两个产品的共同用户任务

Botmux 提供了更多页面，但用户真正要完成的动作仍可归纳为四条路径。Dutydeck 应围绕这四条路径组织能力，而不是围绕 Botmux 的文件夹结构组织页面。

### 路径一是从目标到第一轮执行

用户提出一个目标，选择 Agent 和工作区，提交后要知道请求是否被接收、是否在排队、是否已经开始，以及下一步是否需要本人决定。

Dutydeck 已有任务创建、Agent 配置、工作区、队列和会话详情。Botmux 的可借鉴点是把创建结果和后续进度看作同一条连续路径，并在提交期间保留异步附件、校验失败和草稿状态。Dutydeck 当前创建任务的首轮输入主要是文本、Agent、目录、权限和模型设置，没有发现 Botmux 式初始任务图片附件和群机器人提及补全。

最小炼化是先不引入复杂编辑器。创建任务应增加清晰的接收状态、失败原因和恢复动作，附件与多机器人提及留到 P2，并沿用 Dutydeck 的草稿恢复和幂等请求契约。

### 路径二是离开电脑后仍能跟进

用户从手机或飞书查看任务，判断是否需要回答、批准、停止、补充要求或回到原话题。每个动作都必须能区分受理、执行、送达和最终结果。

Dutydeck 已有飞书任务卡、旁问隔离、结果未知和交接持久化。Botmux 的重要经验是，消息卡片不是另一套任务系统。卡片中的按钮必须绑定当前任务、执行尝试、操作者和卡片版本，按钮回调返回的即时状态不能冒充执行完成。

Dutydeck 的 `workflow/ask-cards.ts` 已支持推荐项、单选、多选、其他输入、一次提问多题和自由文本。这里的缺口是跨场景统一 footer、截止时间、指定答复人、通用确认卡的完整披露检查和终态重绘，不是重新实现 Ask 卡的题型。

### 路径三是从待办回到证据

用户看到一个未读结果或待处理事项，需要直接定位到原任务、原话题、原审批或完整执行记录。

Dutydeck 有 Inbox、任务列表、时间线、变更、终端和结果检视器。Botmux 的差异在于列表行有定位原话题、打开聊天、终端和标记已读等动作，且未读由状态跃迁和活动时间共同驱动。Dutydeck 当前未读结果主要由 `RunSummary.result` 序号驱动，无法完整表达“任务结束但没有最终结果”“出现新的待回答”或“权限结果刚刚到达”。

### 路径四是从配置到可用能力

管理员配置 Agent、飞书、群、自动化或插件，系统要说明已发布、已连接、可选能力被跳过、权限不足和下一步如何继续。

Dutydeck 已有分步飞书配置、草稿保护、插件绑定、设置搜索和错误恢复。Botmux 的接入向导、平台扫码和托管注册属于平台专属能力，不能整体搬入。可借鉴的是把每个能力的状态拆开显示，避免“配置完成”掩盖“消息接收尚未验证”或“某个可选功能未启用”。

## 推荐的信息架构

### 桌面端保留任务中心作为主入口

Dutydeck 当前的桌面侧栏和任务详情已经围绕执行展开。建议将导航语义稳定为三组。

| 组 | 页面和动作 | 用户问题 |
|---|---|---|
| 执行 | 总览、任务、待办、搜索 | 现在什么最需要我处理 |
| 协作 | 飞书机器人、群、自动化、交接 | 任务如何进入团队和外部消息 |
| 检查 | 洞察、用量、节点、设置、插件 | 发生了什么，为什么，如何调整 |

这是一种语义分组，不要求立即新增路由。Botmux 的分组 rail、统一 token 和命令面板可以作为视觉和发现性参考，不能把每个 Botmux 页面变成 Dutydeck 的一级导航。

### 手机端保持四个同级目的地

`MobileTabBar.tsx` 当前的“总览、任务、待办、更多”已经符合手机端的同级目的地原则。管理页面继续进入“更多”，新建任务保持为动作按钮。应补一条体验契约。

- 从列表进入任务详情后，顶部必须有返回列表的明确动作。
- 没有终端、变更或结果资源时不显示空的 segmented tab。
- 终端连接为未知或被阻塞时，显示原因和恢复动作，不能凭 HTTP 会话判断可写。
- 打开抽屉、命令面板和详情后，关闭时恢复原焦点。

Dutydeck 已有侧栏抽屉、焦点恢复和响应式详情，需要通过 Playwright 的 390 像素触摸场景复查完整路径，而不是只做 CSS 调整。

### 首页采用注意力优先，但只保留一个待办来源

Botmux Overview 的 Need、Working、Active、Online 统计和最长等待入口值得借鉴。Dutydeck `WorkspaceOverview` 已经有 attention、active、continue、recent、Inbox 和首次配置提示，因此不应再造一个第二 Inbox。

可迁移的最小交互是把现有统计做成可点击 KPI。点击“需要处理”进入 Inbox，点击“最长等待”进入对应任务并保留回到来源的位置。空态要说明下一步，系统有任务时优先显示阻碍、等待本人决定和结果未知，普通历史结果下沉。

### 会话列表提供可选分组和直接动作

Botmux 工作台按状态、工作区、机器人、聊天和 CLI 动态分组，支持折叠记忆和大列表虚拟化。Dutydeck 当前 `SessionList` 主要按 workspace 分组并把进行中任务置顶。

建议采用以下最小版本。

1. 默认仍按工作区分组，保证现有用户的视觉稳定。
2. 增加状态、Agent、来源聊天三个可选分组维度，折叠状态存入本地偏好。
3. 任务行加入“打开飞书话题”“在原话题定位”“打开聊天”菜单。只有后端有可靠链接和权限时才显示动作。
4. 对大列表加入可测量的虚拟化或分页，不为小列表引入复杂滚动框架。

行内动作需要显示冷却、失败原因和回执状态。发送成功不能直接写成已接手，链接不存在时要回退到任务详情而不是生成假的深链。

## 用户体验和交互契约

### 状态必须能回答四个问题

每个 Web 行、飞书卡片和终端面板都应能回答请求是否收到、是否排队、是否执行、是否已交付。以下状态词是建议的跨界面词汇。

| 状态 | 用户看到的主文案 | 可以做的动作 | 不得暗示 |
|---|---|---|---|
| 已收到 | 已收到，正在准备 | 查看状态、取消尚未开始的请求 | Agent 已经读到 |
| 排队中 | 排队中，前面还有 N 项 | 查看队列、取消、在符合条件时插话 | 已经执行 |
| 执行中 | 正在执行当前目标 | 查看进度、旁问、停止 | 终端文字就是最终结果 |
| 等待决定 | 等你回答或批准 | 回答、批准、拒绝 | 旁问会代替回答 |
| 结果未知 | 无法确认是否执行 | 查看记录、人工标记或重做 | 可以安全自动重发 |
| 已完成 | 已完成，结果已交付或待查看 | 查看证据、追问、归档 | 所有子任务都完成 |

Dutydeck 的部分飞书状态已经区分排队，部分 Web 任务摘要仍把排队作为“系统已承诺推进”的 active 语义。这里不要求立刻改变后端生命周期，而是要求各界面显示独立的“排队中”标签、图标和副文案。只有可靠的队列时间才显示等待时长。

### 待决定卡应有统一语法

Botmux Ask 卡把 quick、form、input 和 text reply 统一到一个视觉系统，并对卡片宽度、控件数量、截止时间、指定答复人和 settled 状态做降级。Dutydeck 已有确认卡、提问卡、计划卡和权限卡，但视觉和失败回执仍分散在不同 presenter。

建议新增一个内部的待决定卡语法层，不把它直接暴露为插件 API。它至少要接收以下信息。

- 决定类型，包括权限、回答、计划、交接和普通选择
- 当前状态，包括待处理、已处理、已过期、已失效、无权限和结果未知
- 原始版本、任务、执行尝试和卡片消息标识
- 完整披露是否通过，以及被隐藏的是凭据还是关键操作范围
- 指定答复人和下一步动作

点击后先返回“已受理”或“卡片已失效”的同步结果，再等待执行或投递回执。旧卡、坏 nonce、过期版本和无权限要显示不同文案。无权限时要说明谁可以处理，或者已经向谁发起授权申请，不能只返回泛化拒绝。

这一层首先覆盖 `LarkConfirmCards` 的通用确认路径。workflow ask 和 permission 已有 generation、cardId、旧卡和超时保护，不能把已有保护重复实现成另一套存储。

### 排队和过程卡不能共用加载语义

当前 `apps/server/src/lark/cards/status.ts` 会把部分 queued 状态投影为用户可见的 running，并在副标题写排队位置。这样在手机上容易被理解为 Agent 已开始。

最小改动是增加 queued presentation。它使用灰色或中性图标，不显示 spinner，首行写“排队中”，摘要写前方项目数。过程、操作按钮和最终状态保持原有账本，不通过前端颜色改变执行语义。

### 旁问是只读查询，不应借用主任务输入框

Dutydeck 已在 `inbox/side-question.ts` 识别 `/btw` 并排除主任务上下文。下一步应补齐交互外观。

- 消息和回答使用独立的旁问标签和消息编号。
- 发送中、无证据、已回答和发送失败分别有稳定状态。
- 旁问只能读取已公开事实，不能审批、停止、插话或修改主任务。
- 无法确认目标轮次、权限或送达时，不写回群主时间线。

Botmux 的自由文本旁问和临时会话不是 Dutydeck 的直接缺口。首版应优先使用宿主已有的阶段、阻塞、队列和回执事实。

### 未读要分为结果未读和需要处理

Botmux 的 unread ledger 同时观察状态从 working 到 idle 的跃迁和页面关闭期间的新活动。Dutydeck 的 `unread-results.ts` 以结果序号为主要依据。

建议不再用一个蓝点表示所有未读。至少拆成两类。

- 结果未读。任务完成、失败、恢复或结果投递后用户尚未查看。
- 需要处理。等待回答、权限决定、结果未知或交接需要确认。

记录应绑定任务和执行尝试，并在刷新后保持。SSE 断开、迟到回执和无最终结果的结束状态要有专门测试，不能靠“有新事件”推断完成。

## 飞书交互闭环

### 一次完整闭环

| 阶段 | 用户看到的内容 | 系统必须记录 |
|---|---|---|
| 收到 | 原消息下确认收到，保留引用和材料边界 | app、chat、thread、message、actor、请求编号 |
| 排队 | 前方项目数和可靠的等待信息 | 任务、尝试、队列版本 |
| 执行 | 当前阶段和可核实的后台工作 | 执行尝试、事件序号、来源消息 |
| 等人 | 问题、选项、指定答复人和截止时间 | 决定编号、卡片版本、nonce、权限 |
| 操作 | 同步返回受理、失效或无权限 | 操作者、目标轮次、动作结果 |
| 完成 | 结果、验证、剩余风险和送达状态 | 结果消息、投递目标、回执 |
| 恢复 | 延迟收到、窗口不完整或未自动重放 | outage window、sentAt、replayWindow、replay decision |

### 交接状态要分段显示

Dutydeck `delivery/agent-handoff.ts` 已持久化逐目标状态，但卡片通常折叠成文本列表。建议在交接面板里显示发送、接单、执行和回报四个阶段，每段带更新时间。按钮从目标能力生成，不能显示已经不可用的“停止”或“打开终端”。

### 迟到回执和断线补收要对用户可见

Dutydeck 已有结果未知和启动恢复语义。Botmux 的补收逻辑还保留 outage window 和 legacy evidence incomplete，并在证据不完整时保守跳过。

建议在原话题增加一条可折叠说明。示例文案是“这条消息在 14:05 延迟收到，补收窗口不完整，系统没有自动重放”。这条文案必须绑定实际补收记录，不得因普通重启或消息沉默自行生成。

### 转发材料保留来源树

Botmux 的 `forwarded-renderer.ts` 保留 merged-forward 的参与者和嵌套层级，并对匿名发送者按出现位置区分。Dutydeck 当前主要保留文章原链接和摘要。

P2 可以在上下文摘要中增加来源标签和层级，例如“转发自 A，内含 B 的代码片段”。相同标题不能合并成同一来源，未知发送者要保留未知标识。原始链接、消息编号和读取失败状态要分开显示，避免自动解析被误认为已读原文。

## 功能差异矩阵

| 能力 | Botmux 的可迁移经验 | Dutydeck 现状 | 决策 | 优先级 |
|---|---|---|---|---|
| 设计 token、分组导航、Toast、Confirm | Calm Console 已形成完整基础层 | 已有 token、分组侧栏、Toast、ConfirmDialog 和焦点处理 | 对齐细节，不搬运页面 | P1 |
| 注意力首页 | KPI、最长等待、在线状态、空态和处理动作 | 已有 attention、Inbox、首次配置和最近任务 | 把现有 KPI 变成可点击入口，保持单一 Inbox | P1 |
| 会话动态分组 | 按状态、工作区、机器人、聊天和 CLI 分组，折叠状态持久化 | 主要按 workspace 分组，进行中置顶 | 增加可选维度和大列表性能保护 | P1 |
| 行内定位 | 直接打开聊天、定位原话题、终端和标记已读 | 后端有链接和映射，任务行入口有限 | 在权限和链接可靠时显示菜单 | P1 |
| 全局搜索 | 搜索会话、归档、内容、Skill、Agent、设置和动作 | 主要搜索动作与任务摘要 | 先加归档和执行记录正文，再扩展设置和 Skill | P1 |
| 未读账本 | 状态跃迁加活动时间，页面关闭后仍可见 | 主要依赖结果序号 | 拆结果未读和需要处理 | P1 |
| 队列状态 | 过程卡区分 queue、running 和 settled | 不同界面语义不完全一致 | 统一 queued presentation，不改变账本 | P1 |
| 待决定卡 | 多问题、推荐标签、降级布局、nonce 和 settled 回显 | 确认卡、提问卡、计划卡已有独立实现 | 建内部公共语法和文案矩阵 | P1 |
| 权限和完整披露 | 控件缺失或范围不全时 fail closed | 已有权限策略和披露检查，卡片外观分散 | 复查所有入口并统一解释 | P0 |
| 结果未知和不自动重发 | 明确 stale、timeout、replay 失败 | 执行账本和恢复语义已具备 | 保持已有策略，补可见回执 | P0 |
| 手机终端 | 复制 sheet、快捷指令、软键盘和 visualViewport | 有响应式终端和权限提示 | 做真实触摸闭环，不先复制实现 | P2 |
| 看板和表格双视图 | backlog 到 done 的看板，拖动和批量动作 | 任务列表和详情已有 | 只在用户有多任务管理需求时增加 | P2 |
| 监控室 | 多会话实时关注和分组 | 有后台状态、节点和会话流 | 先使用现有会话检视，避免第二套监控入口 | P2 |
| 自动化编辑 | 群选择器、cron 模板、next-run、内联校验 | Dutydeck 已支持 at、interval、cron、daily、weekly、timezone、misfire、截止或完成条件、前置命令、workTemplate、revision、幂等和运行历史 | 只借鉴群选择器、next-run 预览和错误反馈视觉，不重做调度模型 | P2 |
| 设置导航 | sticky anchor、移动横向 chips、保存状态 | 设置搜索和表单守卫已有 | 对长设置页做局部改造 | P2 |
| 插件市场 | 目录、版本兼容、安装、更新、启停和结果状态 | 仅安装包绑定和权限解释 | 先做发现、权限预览、安装后绑定 | P2 |
| 创建任务附件和 Bot 提及 | 异步图片、文本 marker/caret 映射、提及补全 | 首次任务主要支持文本与配置 | 先补场景和幂等设计，再实现 | P2 |
| 断线补收文案 | 记录 outage window，保守跳过不完整证据 | 已有恢复和未知结果 | 增加原话题可见的延迟补收说明 | P2 |
| 群 mention 状态 | `/mention-mode status` 和权限边界 | 欢迎文案说明策略，缺少低成本查询 | 只读状态入口，修改仍回 Web | P2 |
| 跨群或跨机器人派单授权 | 目标机器人、发送群、授权范围和原任务绑定的单次授权卡 | Agent handoff 已有发送、接单和结果未知保护，但人类是否需要单独授权取决于当前产品策略 | 若允许 Agent 代用户跨群派单，先设计默认拒绝的 `handoff_consent` 卡。若运行时已经覆盖授权，保留现状 | P1/P2 |
| 值班、Hosted、WeCom、DingTalk、Wiki、Federation | Botmux 的平台和组织扩展 | Dutydeck 有插件和节点边界 | 不复制，按插件或独立领域承接 | P3 |
| 成本和预算 | 启动时注册 pricing resolver 和 budget sink | 已有用量账本和统计 | 先对齐数据定义，暂不复制 Botmux 页面 | P3 |

## 分阶段落地计划

### P0 可靠性门槛

P0 不是新页面，而是所有入口必须遵守的行为契约。

- 许可卡和高风险操作在完整披露失败时不显示允许按钮。
- 旧卡、过期卡、目标变更和坏 nonce 都只能返回失效状态，不能执行新目标。
- 执行结果未知时保留人工核对入口，不自动重发。
- 延迟回执必须绑定原任务和执行尝试，不能落到新一轮。
- 群内状态和错误卡不暴露宿主路径、账号和内部身份。

验收覆盖两个内容相同而尾部不同的命令、旧卡点新计划、撤权后点击、重启后的迟到回执和跨话题链接。需要运行受影响的 Vitest、`pnpm typecheck`、`pnpm build`，涉及终端时加 `pnpm smoke --port 0`。

### P1 执行和回执的一致体验

P1 的目标是让用户在手机或桌面上知道发生了什么，并能安全地做下一步。

1. 统一 queued presentation 和可信等待信息。
2. 建立待决定卡的公共 presenter、状态文案和失败回执矩阵。
3. 扩展 unread ledger，区分结果未读和需要处理。
4. 为任务列表增加可选分组和原话题定位动作。
5. 扩展全局搜索到归档任务和执行记录正文。
6. 把首页 attention KPI 接到既有 Inbox 和任务详情，不新增收件箱。

验证包括 Web DOM、SSE 状态跃迁、刷新后未读恢复、旧卡回调、飞书合成卡、权限变化和 390 像素 Playwright 主路径。真实飞书手机裁剪仍需单独产品验收。

### P2 移动和运营效率

P2 解决高频但不阻断执行安全的效率问题。

- 移动终端的复制、快捷指令、键盘和视觉视口处理
- 会话看板与表格切换
- 监控室或多会话关注视图
- 自动化编辑的 next-run 预览和内联校验
- 长设置页 sticky anchor 和局部保存反馈
- 插件发现到权限预览、安装和绑定的闭环
- 转发树来源摘要和延迟补收说明
- 只读 mention policy 查询
- 创建任务附件和多机器人提及补全

所有插件和附件能力都要验证 `pnpm verify:package`、权限隔离、凭据脱敏和安装后脱离源码目录的运行结果。移动终端必须有真实触摸测试，不能只用 jsdom。

### P3 平台和组织扩展

P3 包括 Hosted、WeCom、DingTalk、Wiki、cluster、oncall、superagent 等 Botmux 专属或平台扩展。除非 Dutydeck 的用户场景、插件边界和权限模型已先得到独立设计，否则不进入核心仓库。

## 依赖和风险

| 风险 | 具体表现 | 缓解方式 |
|---|---|---|
| 状态重复定义 | Web、飞书、终端分别把 queued、running 和 delivered 解释成不同事实 | 先定义共享展示投影，保留执行账本作为唯一事实源 |
| 卡片容量 | 手机端裁剪关键参数后仍留下批准按钮 | 在 presenter 生成阶段做完整披露检查和 fail closed，补合成宽度测试 |
| 身份漂移 | 用户查看 A 的权限，动作落到 B 的轮次或新会话 | 读权限和写动作复核同一 session、task、attempt、actor 和 revision |
| 未知结果 | 网络超时被误判为未执行，自动重发导致重复执行 | 保持 unknown 状态，提供人工核对和明确回执 |
| 信息过载 | 同时有 Dashboard、Inbox、Monitor Room 和任务列表 | 只保留一个 Inbox，首页 KPI 只做已存在列表的入口 |
| 移动端假通过 | 桌面 DOM 通过，但软键盘、复制和卡片裁剪失败 | Playwright 触摸、visualViewport 和真实飞书客户端验收分开记录 |
| 插件供应链 | 市场安装绕过权限和凭据边界 | 先展示来源、版本、权限和兼容性，安装前明确确认，接入 package 验证 |
| 迁移扩大 | 为了复制 Botmux 页面引入新的数据库和路由模型 | 每个切片先证明用户行为缺口，能用现有字段就不改 schema |

## 验证矩阵

| 变化 | 必须验证 |
|---|---|
| Web 导航、列表、搜索、未读 | 受影响 DOM 测试、`pnpm typecheck`、Web Playwright 主流程 |
| 会话生命周期、队列、未知结果 | 受影响 Vitest、`pnpm build`、`pnpm smoke --port 0` |
| 飞书卡片和回调 | 卡片快照、权限和过期回调测试、`pnpm e2e:full` |
| 终端和移动输入 | ACP/PTY 测试、`pnpm build`、移动触摸 Playwright |
| 插件安装和 SDK | 插件隔离测试、`pnpm verify:package` |
| 文档或纯研究 | `git diff --check`，核对路径、命令和中英文主题文档是否需要同步 |

本报告不把合成飞书、假 CLI 或离线原型当作真实客户端验收。任何实现完成后，都要在最终回复中分别说明本地自动化结果和仍未核实的真实环境边界。

## 明确不引入的内容

以下内容在本轮不进入 Dutydeck 核心实现。

- Botmux 的 Bun 构建、桌面宿主、平台扫码和 Hosted 注册流程
- WeCom、DingTalk、Wiki、cluster、oncall、superagent 等平台或组织专属页面
- 复制 Botmux 的完整 Dashboard、独立 Monitor Room 和第二套 Inbox
- 直接接入第三方插件市场并自动安装
- 用终端文本、卡片颜色或发送成功替代执行账本和原生回执
- 把自由文本旁问接入主任务上下文，或者让旁问执行审批、停止和插话

这些边界让 Dutydeck 继续保持现有的领域依赖、执行恢复和插件隔离契约。Botmux 仍然是行为样本和故障样本来源，具体实现必须按 Dutydeck 的 runtime、storage、lark、Web 和 package 验收重写。

## 当前交付状态

- Botmux 本地 master 已快进到 `fa19e0053`，旧指针已备份。
- Dutydeck 已落地 Claude synthetic tool call 和 TraeX 首屏识别两项窄改。
- 受影响 Vitest 166 项通过。
- `pnpm typecheck`、`pnpm build`、`pnpm smoke --port 0` 和 `git diff --check` 通过。
- 本轮代码改动前 Dutydeck master 干净，领先 `origin/master` 两个提交。研究文档尚未推送或部署。
- 本报告新增研究结论，没有宣称真实飞书客户端、付费模型或生产部署已经验证。
