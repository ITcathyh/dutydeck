import type { PermissionMode } from '@dutydeck/shared';

/** buildArgs 的会话上下文（精简字段集） */
export interface AdapterSessionContext {
  sessionId: string;
  /** 将要启动的 CLI 命令（AgentConfig.command）。需要按已安装版本选参数的适配器用它探测。 */
  command?: string;
  cwd?: string;
  resume?: boolean;
  resumeSessionId?: string;
  nativeForkSessionId?: string;
  initialPrompt?: string;
  model?: string;
  /** Named Codex config profile selected for this Agent. */
  codexProfile?: string;
  reasoningEffort?: string;
  /**
   * 由 AgentConfig/Session 传入的权限姿态。缺省按非 full-trust 处理，
   * 适配器不得因旧调用方漏传而默认追加 bypass 参数。
   */
  permissionMode?: PermissionMode;
  /** 续接的是用户从自己终端导入的会话：非 full-trust 时显式给出审批设置，不让 CLI 沿用原会话的跳过权限模式。 */
  pinPermissionMode?: boolean;
  locale?: string;
  /**
   * 会话 env（含 relay 注入的 `dutydeck_relay_url` / `_token` / `_command`）。
   * 供 `injectSessionContext` 把回传命令说明拼进上下文块——命令前缀是运行期
   * 算出的绝对路径，静态文案拿不到，只能经 env 下发。见 shared-hints.ts 注释。
   */
  env?: Record<string, string>;
  /**
   * 计划阶段守卫的 hook 命令（只有 Claude 家族终端由驱动给出）。适配器把它挂成 PreToolUse hook，
   * 没有 active 元数据时直接放行；先出计划的第一阶段驱动写入元数据和脚本，写操作就被拦下。
   */
  planGuardCommand?: string;
  /**
   * 附带材料的 hook 命令（只有 Claude 家族终端由驱动给出）：ready 挂 SessionStart，submit 每条各挂一个 UserPromptSubmit。
   * 适配器确认本机 CLI 能在 hook 失败时拦下消息才挂；没挂上时驱动照旧键入全部内容。
   */
  promptContextCommands?: { ready: string; submit: string[] };
}

/** 后端写接口的最小表面（PtyBackend/TmuxBackend 都满足） */
export interface PtyLike {
  write(data: string): void | boolean | Promise<void | boolean>;
  /** 当前终端屏幕。能核实输入光标时，回调给出本次返回文本中从 0 起算的行号。 */
  readScreen?(onCursor?: (row: number) => void): string | Promise<string>;
  /** 可见光标所在那一行的文字；光标被隐藏时为 null，终端给不出光标位置时为 undefined。 */
  readCursorRow?(): Promise<string | null | undefined>;
  /** 记一条不影响执行的诊断日志。 */
  note?(message: string, details: Record<string, unknown>): void;
  /** Reserve a bounded input viewport before the first byte; returns the restore hook. */
  beginExpandedInput?(columns: number, rows: number): Promise<() => Promise<void>>;
  sendText?(text: string): void | boolean | Promise<void | boolean>;
  sendSpecialKeys?(...keys: string[]): void | boolean | Promise<void | boolean>;
  pasteText?(text: string): void | boolean | Promise<void | boolean>;
  /** Final submission Enter, distinct from a multiline soft-newline Enter. */
  submitInput?(): void | boolean | Promise<void | boolean>;
  /** 后端最近一次输出屏幕数据的时间（Date.now() 毫秒）。写入用户消息前据此等屏幕静止、写入后确认回显。 */
  lastOutputAt?(): number;
  /** 写入器报告花在核对输入框上的时间（毫秒），只用于日志。 */
  noteCheck?(ms: number): void;
  /** 同一 CLI 进程的各次写入共用的身份。driver 每次提交都新建 PtyLike 包装，适配器按进程记状态（如首写）时用它，不要用包装对象本身。 */
  readonly processKey?: object;
}

export interface CliAdapterCapabilities {
  /** CLI emits OSC 7501 program status after terminal negotiation. */
  programStatus?: boolean;
  /** Native user records can prove that terminal input was accepted. */
  nativeInputReceipt?: boolean;
  /** Input typed while a turn runs is merged into it, and the native transcript records whether it was. */
  midTurnInput?: boolean;
  /** 支持 --resume 类会话恢复 */
  resume?: boolean;
  /** 首轮 prompt 走 CLI 参数而非 stdin */
  initialPromptViaArgs?: boolean;
}

export interface CliAdapter {
  readonly id: string;
  readonly capabilities: CliAdapterCapabilities;
  /**
   * 每次 spawn/respawn 前、调用 buildArgs 之前由 driver 等待的异步准备（如探测已安装 CLI 的选项）。
   * env 是即将用于启动 CLI 的子进程环境（已按 child-environment 清洗）；探测结果由适配器自己缓存，buildArgs 保持同步。
   */
  prepareLaunch?(ctx: AdapterSessionContext, env: Record<string, string>): Promise<void>;
  /** 本次 prepareLaunch 已确认的 hook 失败阻断能力；driver 只在真实启动时读取并记录。 */
  guardFailureBlock?(): boolean;
  /**
   * 本次启动能否把会话固定提示交给 CLI 作为系统提示：prepareLaunch 之后调用，能则返回按文件路径生成启动参数的函数。
   * continued 表示续接或分叉已有对话。不实现或返回 undefined 时 driver 照旧把全部提示键入。
   */
  systemPromptArgs?(continued: boolean): ((file: string) => string[]) | undefined;
  /** 构造 spawn 参数（bin 由 driver 层的 AgentConfig.command 提供，适配器不解析 bin 路径） */
  buildArgs(ctx: AdapterSessionContext): string[];
  /** 把 prompt 写进后端（paste+Enter / 分块 stdin / runner 帧，因 CLI 而异） */
  writeInput(backend: PtyLike, prompt: string): void | Promise<void>;
  /**
   * 清空停在输入框里、只含 prompt 自己内容的草稿。只有核实过是自己的、并看到输入框已空才返回 true；
   * 只在最后一次提交按键确定没发出，或 CLI 确认消息没有执行时调用。busy 判断画面是否在执行。
   */
  discardDraft?(backend: PtyLike, prompt: string, busy: (screen: string) => boolean): Promise<boolean>;
  /** 首轮输入前处理 CLI 自己的、可安全识别的启动交互。 */
  prepareInput?(backend: PtyLike, ctx: AdapterSessionContext): void | Promise<void>;
  /**
   * 恢复会话的续接参数片段（仅 resume 能力的适配器实现）。
   *
   * 返回 `null` = **「这个 id 我用不了，别 resume，起新会话」**。driver 收到
   * null 会放弃 resume 改走 fresh spawn，并发一条降级事件告诉用户上下文丢了。
   *
   * 什么时候该返回 null：CLI 自己铸 session id（opencode / codex / cursor…），
   * 而传进来的 id 明显不是它铸的——最典型的是反查失败后 driver 退回来的
   * dutydeck sessionId（`ses_<uuid>` 形态）。这种 id 递给 CLI 必然无效：
   * `opencode -s <不存在的id>` 立刻 exit 1，会话随即被判 failed。宁可丢上下文
   * 起新会话，也不要拿一个必然无效的 id 去启动。
   *
   * 反过来，dutydeck 亲自把 id 钉给 CLI 的适配器（claude `--session-id`、
   * grok `--session-id`、pi、mtr…）永远不该返回 null：那个 id 就是有效的
   * resume 目标。
   *
   * ⚠️ 它只是**续接定位片段**，不是完整 argv——不含模型、权限姿态
   * 等通用参数。driver 走的是 `buildArgs({resume:true})`，本方法负责
   * 两件事：声明 resume 能力，以及裁决「这个 id 能不能用」（见 driver.resume）。
   */
  buildResumeCommand?(sessionId: string): string[] | null;
  // ---- idle pattern 族（喂给 IdleDetector）----
  completionPattern?: RegExp;
  busyPattern?: RegExp;
  /** Current rendered footer evidence that vetoes screen-derived completion. */
  screenBusyPattern?: RegExp;
  /** Current full rendered viewport, with physical rows and indentation retained. */
  isBusyScreen?(screen: string): boolean;
  /** Explicit local terminal cancellation can finish without an assistant record. */
  screenCancelledPattern?: RegExp;
  /** Animated status line in the rendered viewport; a later completion line supersedes it. */
  screenActivityPattern?: RegExp;
  /** Status line of a turn that ended while its background sub-agents still run; a later completion line supersedes it. */
  backgroundWaitPattern?: RegExp;
  idleToBusyPattern?: RegExp;
  readyPattern?: RegExp;
  /** CLI 在屏幕上报告没登录（输入没被受理时 driver 用它区分原因）。 */
  screenLoginRequiredPattern?: RegExp;
  /** 屏幕底部是空的当前输入框（CLI 在等新输入）。只认得出就返回 true；忙碌状态栏由 driver 另行排除。 */
  isIdleScreen?(screen: string): boolean;
  staticBusyPattern?: RegExp;
  staticBusyClearPattern?: RegExp;
  /** 返回要注入到首轮 prompt 前的上下文块（无则 undefined） */
  injectSessionContext?(ctx: AdapterSessionContext): string | undefined;
}
