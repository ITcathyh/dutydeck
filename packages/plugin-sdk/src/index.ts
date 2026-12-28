/** The public SDK has no dependency on Dutydeck's server, storage or private workspace packages. */
export const PLUGIN_API_VERSION = 1;
export interface PluginBindingContext {
  bindingId: string;
  revision: number;
  plugin: string;
  config: Readonly<Record<string, unknown>>;
  getSecret(key: string): Promise<string | undefined>;
}
export interface ScenarioMessage {
  messageId: string; chatId: string; threadId?: string; rootId?: string;
  senderKind: 'human' | 'bot'; senderAppId?: string; senderOpenId?: string;
  messageType: string; text: string; mentionsSelf: boolean; mentionsOther: boolean;
  /** topic 模式才有：大家在说的那条通知（来源机器人发的）的正文，含链接。 */
  rootText?: string;
}
export interface ScenarioContextResult {
  items: Array<{ id: string; title: string; text: string; url?: string }>;
  missing: string[];
}
export interface ScenarioProvider {
  id: string;
  match?(input: { binding?: PluginBindingContext; message: ScenarioMessage; params: Readonly<Record<string, unknown>>; signal: AbortSignal }): { matched: boolean; dedupeKey?: string } | Promise<{ matched: boolean; dedupeKey?: string }>;
  context?(input: { binding?: PluginBindingContext; scope: { appId: string; chatId: string }; message: ScenarioMessage; params: Readonly<Record<string, unknown>>; maxChars: number; signal: AbortSignal }): Promise<ScenarioContextResult>;
  correlationKey?(input: { entries: Array<{ label: string; lines: string[] }> }): Record<string, string> | undefined;
}
export type PluginHookEvent = 'task.received' | 'task.beforeRun' | 'tool.beforeCall' | 'permission.request' | 'task.completed' | 'verification.completed' | 'delivery.completed' | 'notify';
/** hook 子进程从 stdin 读到的 JSON。 */
export interface PluginHookInput {
  event: PluginHookEvent;
  plugin: string;
  /** Host-generated immutable event identity; plugin input cannot override it. */
  eventId?: string;
  /** Binding revision used for this event when the event is binding-scoped. */
  bindingRevision?: number;
  /** Host-resolved actor for events where the originating task/tool exposes one. */
  actor?: { kind: 'installation_owner'; id: 'installation_owner' } | { kind: 'channel'; id: string; appId: string } | { kind: 'unspecified' };
  botAppId?: string;
  chatId?: string;
  sessionId?: string;
  taskId?: string;
  attemptId?: string;
  cwd?: string;
  payload: Record<string, unknown>;
}

/** hook exit 0 时 stdout 可选的 JSON；各字段在哪些事件生效见 server 的 hooks.ts。 */
export interface PluginHookOutput {
  decision?: 'allow' | 'deny' | 'ask';
  reason?: string;
  additionalContext?: string;
  updatedPrompt?: string;
}

export interface PluginApi {
  plugin: { name: string; version?: string; root: string; dataDir: string };
  /** Legacy installation configuration. New integrations use input.binding instead. */
  config: Readonly<Record<string, string>>;
  registerCiProvider(provider: CiProvider): void;
  registerResultTool(tool: PluginResultTool): void;
  registerQuery(query: PluginQuery | PluginChatQuery): void;
  registerAction(action: PluginAction): void;
  registerScenarioProvider(provider: ScenarioProvider): void;
  /** id 必须已在清单 credentialProviders 里声明；声明了但没有注册时整个插件不加载。 */
  registerCredentialProvider(provider: CredentialProvider): void;
  /** 团队待办的外部来源；只在启用了绑定的机器人或群里可选。 */
  registerFollowupProvider(provider: FollowupProvider): void;
  /** 告诉团队记忆本业务里什么该记、哪些消息不用看；只对启用了绑定的机器人或群起作用。 */
  registerTeamMemoryProvider(provider: TeamMemoryProvider): void;
  /** context.signal 在 handler 超过 timeout 时 abort；宿主不再等待结果，handler 应据此停止后台工作。 */
  registerHookHandler(event: PluginHookEvent, handler: (input: PluginHookInput, context: { signal: AbortSignal }) => PluginHookOutput | void | Promise<PluginHookOutput | void>, options?: { timeout?: number; matcher?: string }): void;
}
/** An identity helper for typed, self-contained provider entrypoints. */
export function definePlugin(register: (api: PluginApi) => void | Promise<void>) { return register; }

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** Deliberately small, serializable JSON Schema subset. Unknown keywords are rejected. */
export interface PluginToolSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  properties?: Record<string, PluginToolSchema>;
  required?: string[];
  additionalProperties?: false;
  items?: PluginToolSchema;
  enum?: Array<string | number | boolean>;
  minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number;
  minItems?: number; maxItems?: number;
}
export type PluginToolBinding = PluginBindingContext;
export interface PluginToolIdentity {
  sessionId: string; taskId: string; attemptId: string; runId: string;
  actor: { kind: 'installation_owner'; id: 'installation_owner' } | { kind: 'channel'; id: string; appId: string };
  channel: 'web' | 'lark'; botAppId?: string; chatId?: string; cwd: string; workspaceRoot: string;
  /** Root message ID of the Lark topic bound to this session, when known. */
  rootMessageId?: string;
}
/** Authenticated inbound message; never a fabricated task or session. */
export interface PluginCommandIdentity {
  kind: 'command'; eventId: string;
  actor: { kind: 'channel'; id: string; appId: string };
  channel: 'lark'; botAppId: string; chatId: string; cwd: string; workspaceRoot: string;
}
export interface PluginToolContext {
  identity: Readonly<PluginToolIdentity>; binding: PluginToolBinding;
  signal: AbortSignal; actionId?: string;
}
interface ToolDefinition {
  name: string; description: string;
  /** Change whenever execution or reconciliation semantics become incompatible. */
  version: string;
  inputSchema: PluginToolSchema;
  /** Pure selector. Must return the exact resource on which execute operates. */
  resource(input: unknown, binding: PluginToolBinding): string;
  /**
   * Operation category id, for example `delete-records` (lowercase letters, digits and hyphens, starting with a letter).
   * When an administrator has a confirmation rule for this category, the host asks the designated approvers
   * before every execution and runs the tool only for the exact approved input. Without a matching rule it has no effect.
   */
  operationCategory?: string;
}
export interface PluginQuery extends ToolDefinition {
  commandOutput?: never;
  execute(input: unknown, context: PluginToolContext): Promise<JsonValue>;
}
export interface PluginChatQuery extends ToolDefinition {
  /** Explicit consent to expose this query output in the originating chat. Private results must omit this. */
  commandOutput: 'chat';
  execute(input: unknown, context: Omit<PluginToolContext, 'identity'> & { identity: Readonly<PluginToolIdentity | PluginCommandIdentity> }): Promise<JsonValue>;
}
export interface PluginAction extends ToolDefinition {
  execute(input: unknown, context: PluginToolContext & { actionId: string }): Promise<{ receipt: string }>;
  reconcile?(context: PluginToolContext & { original: Readonly<PluginToolAction>; actionId: string }): Promise<{ status: 'succeeded' | 'failed' | 'unknown'; receipt?: string }>;
}

/** 提供方从远端地址解析出的仓库；slug 是平台上的完整路径，例如 `owner/repo` 或 `group/sub/repo`。 */
export interface CiRepository { owner: string; name: string; slug: string }

/** 一次构建（工作流运行、流水线）。id 在同一仓库内唯一；attempt 是同一 id 的重跑次数，从 1 开始。 */
export interface CiRun {
  id: number;
  name: string;
  attempt: number;
  headSha: string;
  status: 'queued' | 'running' | 'completed';
  /** 已完成时的归一化结果；`failed` 用于「出现新的失败构建」判断。 */
  result?: 'success' | 'failed' | 'cancelled' | 'skipped' | 'neutral';
  /** 平台原始结论，只用于展示。 */
  conclusion?: string;
  url: string;
}

export interface CiPipelineQuery {
  repository: CiRepository;
  sha: string;
  /** 平台上的工作流名、文件名或 ID；不传表示这个提交上的全部构建。 */
  workflow?: string;
  /** 只返回已完成的构建。 */
  completedOnly?: boolean;
}

export interface CiPipelineStatus {
  /** 汇总状态：有未完成的为 running，全部完成且有失败为 failed，全部成功为 success，没有构建为 unknown。 */
  state: 'pending' | 'running' | 'success' | 'failed' | 'cancelled' | 'unknown';
  runs: CiRun[];
}
export interface CiFailureLog { job?: string; stage?: string; reason?: string; log?: string }
export interface CiPullRequestInput { title: string; body?: string; head: string; base: string; draft?: boolean }
/**
 * PR 当前状态。`headBranch`、`baseBranch`、`headRepository`、`title` 可选：给了 `headBranch` 的 provider 才支持
 * 认领已有 PR（`/pr follow`）；`headRepository` 与 `matchRepository` 返回的 slug 同一写法，用来拒绝来自 fork 的 PR，不给时拒绝认领。
 */
export interface CiPullRequestState {
  state: 'open' | 'closed' | 'merged'; headSha?: string;
  headBranch?: string; baseBranch?: string; headRepository?: string; title?: string; url?: string;
}
export interface CiReviewComment {
  id: string; author?: string; body: string; path?: string; line?: number; url?: string; createdAt?: string;
  /** 作者是仓库所有者、成员或协作者，且不是机器人；由 provider 判定。不是 true 的评论不会被自动交给 Agent 修改，只发卡片问人。 */
  trusted?: boolean;
  /** 作者是机器人账号（例如覆盖率、依赖更新机器人）。 */
  isBot?: boolean;
  /** 平台给出的作者与仓库的关系（例如 GitHub 的 OWNER、MEMBER、COLLABORATOR、CONTRIBUTOR、NONE），卡片上展示用。 */
  authorAssociation?: string;
}
export interface CiWebhookRequest { rawBody: Uint8Array; headers: Record<string, string | string[] | undefined>; query?: Record<string, string | undefined> }
/** `signedAt`：签名覆盖的时间（毫秒），宿主据此做 5 分钟重放窗口。失败默认 401。 */
export type CiWebhookVerification = boolean | { ok: true; signedAt?: number } | { ok: false; statusCode?: 400 | 401; code?: string; message?: string };
export interface CiWebhookEvent {
  /** pipeline：构建结果；pull_request：合并请求的打开、更新、合入、关闭；review 留给 PR 闭环。 */
  kind: 'pipeline' | 'pull_request' | 'review' | 'other';
  /** 与 matchRepository 返回的 slug 同一写法。 */
  repository: string;
  branch?: string;
  /** 合并请求编号（PR number、MR iid）。 */
  pullRequest?: number;
  headSha?: string;
  /** pipeline：success、failed（其余值宿主忽略）；pull_request：open、reopen、update、merge、close。 */
  state: string;
  runId?: string;
  url?: string;
  /** 事件里的操作人只做记录，任务身份不随它切换。 */
  operator?: string;
  failures?: CiFailureLog[];
  /** 用于去重；不给时宿主按请求体哈希去重。 */
  eventId?: string;
  /** 事件发生时间（毫秒）；给了就做 5 分钟重放窗口检查（`timeIsAdvisory` 除外）。 */
  occurredAt?: number;
  /** 事件时间不是投递时间（例如 GitHub 的 updated_at，排队、停机后重投会很旧）：只用来排序，不做重放窗口检查，重放靠 eventId 去重。 */
  timeIsAdvisory?: boolean;
}

/** 宿主每次调用 provider 异步方法时传入；超过宿主时限时 abort，请传给 fetch 等请求并停止后续分页。 */
export interface CiCallContext { signal: AbortSignal }
export type CiProviderCall = 'getPipelineStatus' | 'getFailureLogs' | 'createPullRequest' | 'listReviewComments' | 'getPullRequest' | 'postComment' | 'webhook.verify' | 'webhook.parse';

/**
 * CI 提供方。核心不认识任何具体平台：`/ci`、自动续作、「出现新的失败构建」条件和
 * `POST /api/hooks/<id>` 都经这里。可选方法缺失时对应能力不可用。
 * 方法抛出的错误可带 `statusCode`（4xx 会原样回给调用方）和 `code`。
 */
export interface CiProvider {
  id: string;
  /** 给人看的名字，例如「GitHub Actions」；会出现在卡片、提示词和 Web 上。 */
  displayName: string;
  /** 合并请求编号的写法，默认 `#<n>`。 */
  changeRequestLabel?(number: number): string;
  /** 各方法的总时限（毫秒），不给时宿主用 25 秒；宿主会夹到 1 秒和自己的上限之间（getPipelineStatus 最多 25 秒，其余最多 120 秒）。 */
  callTimeoutMs?: Partial<Record<CiProviderCall, number>>;
  /** 远端地址归这个提供方时返回仓库，否则 undefined。例如 git@host:org/repo.git。 */
  matchRepository(remoteUrl: string): CiRepository | undefined;
  /** 轮询用：`/ci wait`（未配 webhook 时）、Web「等待 CI」、「出现新的失败构建时执行」。 */
  getPipelineStatus?(query: CiPipelineQuery, context?: CiCallContext): Promise<CiPipelineStatus>;
  /** 失败构建的任务与日志末尾；webhook 事件没带失败明细时宿主用它补齐修复证据。 */
  getFailureLogs?(repository: CiRepository, runId: string, context?: CiCallContext): Promise<CiFailureLog[]>;
  createPullRequest?(repository: CiRepository, input: CiPullRequestInput, context?: CiCallContext): Promise<{ id: string; number: number; url: string }>;
  listReviewComments?(repository: CiRepository, pullRequest: number, context?: CiCallContext): Promise<CiReviewComment[]>;
  /** PR 当前状态；`/pr` 跟进据此在合并或关闭后停止。没有时只能靠 webhook 的 pull_request 事件得知。 */
  getPullRequest?(repository: CiRepository, pullRequest: number, context?: CiCallContext): Promise<CiPullRequestState>;
  postComment?(repository: CiRepository, pullRequest: number, body: string, context?: CiCallContext): Promise<{ id: string; url?: string }>;
  /** 有 webhook 时 `/ci wait`、`/ci fix` 走事件驱动的续作与修复。 */
  webhook?: {
    verify(request: CiWebhookRequest, context?: CiCallContext): CiWebhookVerification | Promise<CiWebhookVerification>;
    /** 不处理的事件返回 undefined；请求体无法解析时抛出带 statusCode 400 的错误。 */
    parse(request: CiWebhookRequest, context?: CiCallContext): CiWebhookEvent | undefined | Promise<CiWebhookEvent | undefined>;
  };
}

/**
 * 访问外部系统时用谁的身份：`bot` 固定用机器人账号；`requester` 固定用本轮请求人本人的授权；
 * `read_bot_write_requester` 读用机器人账号、写用请求人本人。
 */
export type CredentialIdentityMode = 'bot' | 'requester' | 'read_bot_write_requester';
/** 清单 `credentialProviders` 的一项，键是提供方 id。 */
export interface CredentialProviderDeclaration {
  /** 给人看的外部系统名字，出现在私信、授权页和结果卡上。 */
  displayName: string;
  /** 告诉 Agent 什么时候该用它。 */
  description: string;
  identity: CredentialIdentityMode;
  /** 可选：bindingConfig 里一个枚举字段的名字，取值为身份模式；让管理员按机器人或群选择，未设置时用 identity。 */
  identityConfig?: string;
  /** 允许注入的环境变量名。命令启动前先从继承环境里删掉这些名字，再写入本次的值。 */
  env: string[];
  /**
   * 可选：操作类别，键是类别 id，只能用小写字母、数字和连字符，以字母开头；管理员为同一编号写了确认规则时，执行前要由指定的人确认。声明后管理员可以按类别决定用谁的身份，命令由宿主代为执行，必须实现 resolveCommand。
   * kind：read 只读；write 新增、修改；restricted 删除、改结构等，要单独写明才会开放。
   */
  operations?: Record<string, { label: string; kind: 'read' | 'write' | 'restricted' }>;
}
/** 宿主从本轮原始消息核实的请求人；不来自 Agent 参数或消息正文。 */
export interface CredentialRequester { appId: string; openId: string }
export interface CredentialCallContext {
  binding: PluginBindingContext;
  /** 超过宿主时限时 abort；请传给 fetch 等请求。 */
  signal: AbortSignal;
}
export type CredentialIssueResult =
  | {
      status: 'issued';
      /** 凭据值；命令输出里出现时宿主会抹掉，每个值至少 8 个字符。 */
      env: Record<string, string>;
      /** 不敏感的值，例如接口地址；不做脱敏。 */
      publicEnv?: Record<string, string>;
      /** 失效时间（毫秒时间戳）。用请求人身份时必填，且不得晚于 24 小时后。 */
      expiresAt?: number;
      /** 刷新令牌轮换后的新授权内容；宿主替换原来保存的那份。 */
      grant?: JsonValue;
    }
  /** 外部系统已不认这份授权；宿主删除它并重新请本人授权。 */
  | { status: 'authorization_required' };
/** 一条命令要做什么。解析不出来、有歧义或带了不认识的参数时不要猜，返回 undefined。 */
export interface CredentialResolvedCommand {
  /** 清单 operations 里的类别 id。 */
  operation: string;
  /** 命令涉及的全部资源的唯一标识，宿主逐个与白名单精确比较。别名、短链换不成唯一标识时返回 undefined。 */
  resources: string[];
  /**
   * 宿主实际执行的命令，第一项是可执行文件的绝对路径。用解析结果重新拼出来，不要原样转发 Agent 的参数。
   * 退出码 0 表示成功，124 表示结果未知（例如请求发出后没有等到答复），其他值表示确定没有执行。
   */
  command: string[];
}
/**
 * 外部凭据提供方：负责一类外部系统。授权内容由宿主按请求人分开保存，提供方每次只拿到当前请求人的那一份；
 * 提供方自己若要缓存，必须按 requester 区分。抛出的错误内容不会给 Agent 或用户看。
 */
export interface CredentialProvider {
  id: string;
  /** 声明了 operations 时必须实现。args 是 Agent 写的完整命令，第一项是命令名；按逐个参数给出，没有经过 shell。 */
  resolveCommand?(input: CredentialCallContext & { args: readonly string[] }): Promise<CredentialResolvedCommand | undefined>;
  /**
   * `owner` 是机器主人在本机的登录：先确认登录仍有效，失效返回 authorization_required；命令自己读取本机登录时 env 可以为空。
   * 有人授权代写时，requester 和 grant 是授权人的，不是发起这一轮的人的。
   * `identity` 为 bot 时没有 requester 和 grant。读写分开的模式下，`access: 'read'` 必须给只读凭据，宿主不检查命令内容。 */
  issue(input: CredentialCallContext & (
    | { identity: 'bot' | 'owner'; access: 'read' | 'write' }
    | { identity: 'requester'; access: 'read' | 'write'; requester: CredentialRequester; grant: JsonValue }
  )): Promise<CredentialIssueResult>;
  /** 返回外部系统的授权页地址；必须原样带上 state，并让它回跳到 redirectUri。pending 只在宿主内存里保存到回跳。 */
  beginAuthorization?(input: CredentialCallContext & { requester: CredentialRequester; redirectUri: string; state: string }): Promise<{ url: string; pending?: JsonValue }>;
  /** 用回跳参数换取授权内容。account 是外部系统里的账号名，只给本人和安装管理员看；要能区分不同账号，名字变了或没给，本人确认过的代写授权就要重新确认。 */
  completeAuthorization?(input: CredentialCallContext & { requester: CredentialRequester; redirectUri: string; params: Readonly<Record<string, string>>; pending?: JsonValue }): Promise<{ grant: JsonValue; account?: string }>;
  /** 用户撤销授权后通知外部系统；宿主已先删除本地保存的授权。 */
  revokeAuthorization?(input: CredentialCallContext & { requester: CredentialRequester; grant: JsonValue }): Promise<void>;
  /** 命令结束或本轮结束后立即作废这次签发的凭据。 */
  release?(input: CredentialCallContext & { env: Readonly<Record<string, string>> }): Promise<void>;
}

/** 外部系统里的人。openId 是对方在当前飞书应用下的 open_id，不知道就不给；管理员也可以在巡检设置里按 id 对应。id 是对方在外部系统里的编号，系统没有编号时才填名字；名字可能重名，宿主不用 name 认人。 */
export interface FollowupPerson { id: string; name?: string; openId?: string }
/**
 * 外部系统里的一条待办。时间用 ISO 8601，日期用 YYYY-MM-DD；没有的字段不要给，也不要填猜测值。
 * 任何一条不合格式，宿主都会放弃这一次读取，不会拿残缺数据去提醒人。
 */
export interface FollowupItem {
  id: string;
  title: string;
  /** open 未完成；done 已完成；cancelled 决定不做。 */
  status: 'open' | 'done' | 'cancelled';
  url?: string;
  owner?: FollowupPerson;
  dueDate?: string;
  /** 取值必须在 list 返回的 priorities 里。 */
  priority?: string;
  updatedAt?: string;
  closedAt?: string;
  /** 每次修改都会变的版本；不给时宿主按内容比较。 */
  version?: string;
  /** 这条待办对应哪些反复出现的信号。新增时给的 signalKey 要能从这里读回来，宿主只靠它判断这类信号立过项没有。 */
  signalKeys?: string[];
  /** 关闭时的结论。 */
  conclusion?: string;
}
/** 反复出现的信号，例如一类报警。key 对同一类信号保持不变。 */
export interface FollowupSignal {
  key: string;
  title: string;
  /** since 以来出现的次数，和出现过的天数。 */
  count: number;
  days: number;
  lastAt: string;
  url?: string;
  conclusion?: string;
}
/** 宿主要写入的内容；只有新增和修改，没有删除。requestedBy 是点了按钮的人，由宿主核实。 */
export type FollowupChange = {
  requestedBy: FollowupPerson;
  /** 点的人要自己负责（认领）：负责人写不进去时按失败处理，不要新增或修改。 */
  ownerRequired?: true;
} & (
  /** dedupeKey 对同一次点击保持不变，外部系统支持时用来防止重复新增。提供 signals 的来源必须存下 signalKey；存不下就按失败处理，不要新增。 */
  | { kind: 'create'; dedupeKey: string; title: string; description: string; owner?: FollowupPerson; dueDate?: string; priority?: string; signalKey?: string }
  /** expectedVersion 是刚刚重新读到的版本；note 要追加到说明或评论里，不要覆盖原有内容。 */
  | { kind: 'update'; id: string; expectedVersion?: string; status?: FollowupItem['status']; owner?: FollowupPerson; dueDate?: string; priority?: string; note: string }
);
export interface FollowupCallContext {
  binding: PluginBindingContext;
  /** 超过宿主时限时 abort；请传给 fetch 等请求。 */
  signal: AbortSignal;
}
/**
 * 团队待办的外部来源。外部系统是状态的唯一来源，宿主只存链接、上次看到的状态和提醒记录。
 * 读取由提供方在进程内完成；写入只给出命令，由宿主按管理员写明的身份规则执行并记审计。
 * 抛出的错误内容不会给用户看；配置有误等需要管理员处理的，在错误上加 `userMessage` 字符串，宿主会显示它（不要带凭据）。
 */
export interface FollowupProvider {
  id: string;
  /** 给人看的名字，例如「团队待办表」。 */
  displayName: string;
  /**
   * 全部未完成的待办、closedSince 以来关闭的待办，以及带 signalKeys 的全部待办（不管关闭多久，否则同一类信号会重复立项）。没读全时 complete 给 false：宿主不会据此判断「没有对应的待办」。
   * priorities 从高到低列出优先级的全部取值；没有这个字段的系统不要给。
   */
  list(input: FollowupCallContext & { closedSince: string }): Promise<{ items: FollowupItem[]; complete: boolean; priorities?: string[] }>;
  /** 写入前重新读取这一条；已经不存在时返回 undefined。 */
  get(input: FollowupCallContext & { id: string }): Promise<FollowupItem | undefined>;
  /** 可选：since 以来反复出现的信号。 */
  signals?(input: FollowupCallContext & { since: string }): Promise<{ signals: FollowupSignal[] }>;
  /**
   * 可选：由绑定里填写的配置（没填的项不补默认值）算出读写的是哪份数据、怎么读。结果变了，宿主就让已发的卡片失效并重新预览。
   * 只影响展示或程序位置的配置不要算进去。不实现时，配置有任何改动都算变了。
   */
  target?(config: Readonly<Record<string, unknown>>): string;
  /** 可选：没有时只提醒，不提供写入按钮。 */
  write?: {
    /** 同一个插件里声明了 operations 的凭据提供方 id；它的 resolveCommand 要能解析下面给出的命令。 */
    credentialProvider: string;
    /** 每个参数一项，第一项是命令名，和 Agent 自己写的命令同一格式。能提前看出配置不全时在这里抛错（可带 `userMessage`），宿主就不会执行。 */
    command(change: FollowupChange, binding: PluginBindingContext): string[];
    /** 从新增命令的标准输出里取出新待办的编号。 */
    created(output: string): { id: string; url?: string } | undefined;
    /** 可选：标题写进外部系统之后的样子。写入时会改动某些字符的来源要实现，否则宿主认不出已经有同样的一条。 */
    title?(title: string): string;
    /** 可选：从命令结果里取出要给点按钮的人看的一句话：没写成的原因，或写成了但哪些内容没写上。不要带凭据。 */
    notice?(result: { exitCode: number; stdout: string; stderr: string }): string | undefined;
    /** 外部系统有专门的「提出人」字段、且 command 会填写时给 true；否则宿主把提出人写进说明文字。 */
    recordsRequester?: boolean;
  };
}

/** 群里的一条消息，交给 accept 判断要不要进团队记忆的整理。 */
export interface TeamMemoryCandidate {
  chatId: string;
  messageId: string;
  text: string;
  rootId?: string;
  threadId?: string;
  /** 发送时间，ISO 格式。 */
  sentAt: string;
}
/** 团队记忆的业务补充。收集、整理、复核和存储都由宿主完成。 */
export interface TeamMemoryProvider {
  id: string;
  /** 给人看的名字，例如「支付业务」。 */
  displayName: string;
  /** 本业务里什么该记、什么不该记，最多 2000 字；只放进整理用的提示词。 */
  guidance: string;
  /** 可选：返回 false 的消息不进整理。抛错或超过 2 秒按接受处理。 */
  accept?(message: TeamMemoryCandidate): boolean | Promise<boolean>;
  /** 可选：返回交给模型看的群名，用来去掉群名里会被误认成业务对象的标签；其他地方显示的仍是原群名。同步返回；抛错、返回空的或不是字符串时用原名。 */
  chatName?(name: string): string;
}

export interface PluginResultTool {
  name: string; description: string;
  inputSchema: { parse(input: unknown): unknown };
  execute(input: unknown, context: { invocationId: string; requester: Readonly<{ provider: string; tenant: string; subject: string }>; signal: AbortSignal }): Promise<{ files: Array<{ name: string; data: Uint8Array }> }>;
}

export interface PluginToolAction {
  id: string; plugin: string; tool: string; handlerVersion: string;
  bindingId: string; bindingRevision: number; scopeKey: string;
  original: PluginToolIdentity; input: JsonValue; inputDigest: string; resource: string;
  status: 'intent' | 'sending' | 'succeeded' | 'failed' | 'unknown' | 'suppressed'; revision: number; receipt?: string; error?: string;
  /** Host-owned lease used while reconciling an unknown external action. */
  reconcileLease?: { owner: string; expiresAt: number };
  /** Host-owned lease proving that the original execute call is no longer active. */
  executionLease?: { owner: string; expiresAt: number };
  createdAt: string; updatedAt: string;
}

export type PluginPermissionEffect = 'read' | 'write' | 'external_write';
export type PluginFilesystemPermission = 'workspace_read' | 'workspace_write' | 'plugin_data';
/**
 * Host compatibility declaration. `channels` is metadata only and does not affect loading.
 * Installation selects the active artifact and enabled state; bindings and scope control availability.
 */
export interface PluginHostDeclaration { api: string; channels?: Array<'web' | 'lark' | 'cli' | 'mcp'> }
export type PluginDependencies = Readonly<Record<string, string>>;
export interface PluginPermissionsDeclaration {
  secrets?: string[];
  network?: string[];
  filesystem?: PluginFilesystemPermission[];
  effects?: PluginPermissionEffect[];
}

export type PluginWebSlotKind = 'settings' | 'command_palette' | 'task_panel' | 'result_card';
export type PluginWebSlotTarget =
  | { kind: 'command'; command: string }
  | { kind: 'tool'; tool: string };
export type PluginWebSlotElement =
  | { kind: 'text'; label?: string; text: string }
  | { kind: 'status'; label: string; tone?: 'neutral' | 'accent' | 'warning' | 'danger'; value: string }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | { kind: 'action'; label: string; target: PluginWebSlotTarget };
export interface PluginWebSlotDeclaration {
  id: string;
  slot: PluginWebSlotKind;
  title: string;
  description?: string;
  elements: PluginWebSlotElement[];
}

/** Optional reference text, never included in required skillResources or task snapshots. */
export interface PluginToolManual { description: string; path: string; maxBytes: number }
/** Manifest toolManuals: tool name -> logical manual ID -> bounded package text. */
export type PluginToolManuals = Record<string, Record<string, PluginToolManual>>;
