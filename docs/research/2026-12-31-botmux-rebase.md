# Botmux 复基线与 Dutydeck 炼化报告

本报告的 UI、UX、功能和交互深审见 [`2026-12-31-botmux-deep-integration.md`](2026-12-31-botmux-deep-integration.md)。

日期为 2026-12-31。本文记录 `/data00/home/huangyuhang.edu/ai/botmux` 的复基线动作，以及把上游行为安全地吸收到 Dutydeck 的方案。

## 结论

Botmux 已在自己的仓库完成快进更新。旧本地 `master` 为 `313e0166182eaf7beda7e47dd260c53f9a686716`，当前 `master` 与已缓存的 `origin/master` 均为 `fa19e0053f0fafbc09dfa47f9f4c61245f76d631`。旧指针保存在 `backup/pre-rebase-20261231`。

Dutydeck 与 Botmux 没有共同祖先，不能把其中一个仓库直接 rebase 到另一个仓库。一次独立 dry-run 在 Dutydeck 的根提交就出现双方根文件的 add/add 和类型冲突。即使强行解决，结果也会把两套产品树、构建系统和持久化模型拼在一起，无法作为可交付的同步方式。

正确的关系是产品分叉后的选择性炼化。Botmux 作为行为和故障样本来源，Dutydeck 按自己的领域边界重写对应机制，并用自己的执行账本、终端驱动、飞书投递和包发布契约验收。

## 复基线证据

| 项目 | 结果 |
| --- | --- |
| Botmux 旧本地指针 | `313e0166`，2026-10-31 |
| Botmux 当前指针 | `fa19e0053`，2026-12-16 |
| Botmux 快进提交数 | 1,858 |
| Botmux 文件变更 | 7,396 个文件，新增 1,727,196 行，删除 94,652 行 |
| Dutydeck 当前指针 | `e0c1a961`，2026-12-31 |
| Dutydeck 当前提交数 | 201 |
| 共同祖先 | 没有 |
| Botmux 旧指针备份 | `backup/pre-rebase-20261231` |

这次读取的上游终点是本机已缓存的 `origin/master`。对远端再次执行 `ls-remote` 未在限定时间内返回，因此 2026-12-16 之后是否有新的远端提交仍未核实。

## 为什么不能整仓搬运

| 维度 | Dutydeck | Botmux | 炼化判断 |
| --- | --- | --- | --- |
| 构建 | pnpm workspace，多个独立包 | 单包 Bun 项目 | 不能直接复用脚本和依赖树 |
| 代码布局 | `apps/server`、`apps/web`、`packages/*` 按领域拆分 | `src/core`、`src/services`、`src/im`、`src/dashboard` | 路径和依赖方向不对应 |
| 执行状态 | `@dutydeck/runtime` 的执行账本、恢复和未知结果 | Botmux 自己的 worker、bridge 和 durable 协调 | 必须重写状态转换，不能替换核心模块 |
| 飞书接线 | `apps/server/src/lark` 由服务组装注入 | IM、daemon、worker 强耦合 | 只移植输入形状、鉴权和交付语义 |
| 发布 | 包 `exports/files`、Node 产物和 `verify:package` | Bun、桌面和多平台发行链 | 上游发布功能不能直接进入 Dutydeck |
| 数据 | Dutydeck SQLite schema 与迁移版本 | Botmux 自有存储和平台数据 | 只有明确的行为缺口才设计新迁移 |

## 炼化分层

### 已有吸收成果

Dutydeck 之前已经筛选吸收 Botmux 的 P0-P2 可靠性改动。`docs/research/2026-10-21-botmux-implementation.md`、`docs/research/2026-10-31-botmux-implementation.md` 和 `docs/research/2026-12-16-botmux/final-plan.md` 记录了实现、复核和验证。重复 cherry-pick 这些提交会重放已经改名或重构的代码。

### 本轮落地的窄改

本分支只处理两个能直接映射到 Dutydeck 现有包的终端可靠性问题。

| 优先级 | 用户可见问题 | Dutydeck 落点 | 边界 |
| --- | --- | --- | --- |
| P1 | Claude 的 `<synthetic>` 记录若带本地 `tool_use`，不能被提前当成“没有模型回复” | `packages/pty-driver/src/transcript` | 没有 `tool_use` 时仍保留可重试失败，API error 和 sidechain 语义不变 |
| P1 | TraeX 0.216 的首屏装饰和粘贴后提示不能被识别为可写输入框 | `packages/cli-adapters/src/adapters/screen-ready-helper.ts` 与 TraeX 适配器测试 | 只增加有证据的屏幕形状，未知屏幕继续 fail-closed，不用假夹具宣称真机通过 |

### 后续按行为重写

| 优先级 | 处理方式 | 目标领域 |
| --- | --- | --- |
| P1 | 先核对当前任务、attempt、turn，再允许插话或停止 | `packages/agent-runtime` 的 steering 和提交闸门 |
| P1 | 计划卡启停使用版本 CAS，旧卡不能改变新计划 | `apps/server/src/automation` 与 Lark action 路由 |
| P1 | 长命令和代码块保持完整语义，截断只影响展示 | 高风险权限卡与 `apps/server/src/lark` |
| P1 | Codex 输入就绪和草稿状态使用当前屏幕证据 | `packages/cli-adapters` 和 `packages/pty-driver` |
| P2 | 慢下载、历史查询和最终投递按目标身份与回执隔离 | `apps/server/src/lark`、`nodes` 和 `agent-runtime` |
| P2 | 过载采样和容量恢复只借鉴判定边界 | `packages/agent-runtime` 的现有容量与恢复协议 |
| P3 | Hosted、WeCom、Wiki、cluster、oncall 等平台能力先不复制 | 由插件或未来独立领域设计承接 |

更完整的 28 项取舍、证据和交付顺序见 `docs/research/2026-12-16-botmux/final-plan.md`、`evidence.md` 和 `delivery.md`。这些文档中的已交付项不能再次当作待移植项。

## 推荐工作流

1. 更新 Botmux 时保留旧指针，并只把它作为审计来源。当前备份可用于回退本轮快进。
2. 对每个候选提交记录用户场景、Dutydeck 的现有调用链、身份和回执边界，以及是否需要 schema 变化。
3. 在 Dutydeck 独立 worktree 按机制重写。代码不能新建核心模块到 `lark` 的反向依赖，环境变量要走 `child-environment`，新增迁移要同步 schema、迁移和旧库升级测试。
4. 先跑受影响的 Vitest 和 `pnpm typecheck`。涉及会话生命周期时再跑 `pnpm build` 与 `pnpm smoke --port 0`，涉及 Web 主流程时加 `pnpm e2e`，涉及发布产物时加 `pnpm verify:package`。
5. 只有在测试证明状态和回执一致后，才把该切片合入主线。Botmux 的实现或真机结果不能代替 Dutydeck 的本地验证。

## 验证边界

本报告没有宣称真实付费模型、真实飞书应用、真实反向代理或生产部署已验证。TraeX 的真实 0.216 fresh/resume 首写仍需要真实 CLI 环境做手工回归。Botmux 远端 2026-12-16 之后的提交也未核实。
