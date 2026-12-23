/**
 * 会话回传通道（relay）对外契约。
 *
 * 本包**与具体 IM 无关**：不 import 飞书、不 import storage、不 import fastify。
 * 所有外部依赖以「端口」（port）形式注入，由 apps/server 在装配处适配：
 *
 *  - RelaySessionLookup   —— 会话存活性查询（适配 repos.sessions）
 *  - RelayEventPublisher  —— 把回传消息投递进会话事件流（适配 runtime 的事件流）
 *  - RelaySecretStore     —— 签名密钥持久化（结构上兼容 storage 的 ConfigRepository）
 *
 * 这样 relay 可以被 Web 会话、飞书会话、以及将来任何来源的会话共用，
 * 而不像 lark/agent-tools.ts 那样把「必须有飞书绑定」焊死在入口。
 */

/** 回传消息类别：主动推送 / 提问 / 用户回答 */
export type RelayMessageKind = 'send' | 'ask' | 'answer';

/** 单条回传文本（包括显式分享的差异）长度上限。 */
export const relayMessageMaxLength = 32_000;

/** 会话快照：relay 只关心「这个会话还能不能收消息」，不关心其它字段 */
export interface RelaySessionSnapshot {
  id: string;
  state: string;
  archivedAt?: string;
}

/** 会话查询端口 */
export interface RelaySessionLookup {
  get(sessionId: string): Promise<RelaySessionSnapshot | undefined>;
}

/** 投递进事件流的载荷 */
export interface RelayPublishInput {
  eventId?: string;
  handledBy?: string;
  kind: RelayMessageKind;
  text: string;
  askId?: string;
  /** kind === 'ask' 时携带的结构化选项；消费方可据此渲染单选/多选卡片 */
  choices?: RelayAskChoice[];
  /** 选项是否允许多选；仅在 choices 存在时有意义 */
  multiple?: boolean;
  /** 一次问多题：各题的题目和选项；text 是拼好的可读全文 */
  questions?: RelayAskQuestion[];
}

/** 一次问多题时的一题 */
export interface RelayAskQuestion {
  question: string;
  choices: RelayAskChoice[];
  multiple?: boolean;
}

/** 结构化提问选项：value 缺省时以 label 作为最终答案文本 */
export interface RelayAskChoice {
  label: string;
  value?: string;
  /** 选项的补充说明；仅用于展示，不参与答案值。 */
  description?: string;
}

/** 事件流投递端口 */
export interface RelayEventPublisher {
  publish(sessionId: string, input: RelayPublishInput): Promise<void>;
}

/** 签名密钥存储端口（storage 的 ConfigRepository 结构上兼容） */
export interface RelaySecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
}

/** 会话能力凭证 */
export interface RelayCapability {
  sessionId: string;
  token: string;
}

/** 提问的终态 */
export type RelayAskStatus = 'pending' | 'answering' | 'answered' | 'cancelled' | 'expired';

/** 提问记录（对外只读投影） */
export interface RelayAskRecord {
  version?: 1;
  mode?: 'return-answer';
  requestId?: string;
  questionBody?: string;
  diff?: string;
  supersedes?: string;
  timeoutMs?: number;
  handledBy?: string;
  taskId?: string;
  attemptId?: string;
  id: string;
  sessionId: string;
  question: string;
  status: RelayAskStatus;
  createdAt: string;
  expiresAt: string;
  answer?: string;
  reason?: string;
  /** 结构化选项；缺省表示自由文本提问，渲染侧维持原样 */
  choices?: RelayAskChoice[];
  /** 是否多选；缺省/false 为单选，仅在 choices 存在时有意义 */
  multiple?: boolean;
  /** 一次问多题，与 choices 互斥；question 是拼好的可读全文，不认识这个字段的消费方按自由文本提问处理 */
  questions?: RelayAskQuestion[];
  /** 多题逐题作答时每题的答案，与 questions 一一对应；用一段文字统一回复时没有，只有 answer */
  answers?: string[];
}

export interface RelayAskStore {
  /** Together these allow durable history reads without restoring terminal records. */
  getSync?(id: string): RelayAskRecord | undefined;
  listUnsettled?(): Promise<RelayAskRecord[]>;
  get(id: string): Promise<RelayAskRecord | undefined>;
  list(): Promise<RelayAskRecord[]>;
  compareAndSet(expected: RelayAskRecord | undefined, record: RelayAskRecord): Promise<boolean>;
}

/**
 * relay 错误。形态对齐 lark/agent-tools.ts 的 AgentGroupToolError：
 * 路由层直接 `reply.code(error.statusCode).send(error.response())`。
 */
export class RelayError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'RelayError';
  }

  response() {
    return { error: { code: this.code, message: this.message } };
  }
}
