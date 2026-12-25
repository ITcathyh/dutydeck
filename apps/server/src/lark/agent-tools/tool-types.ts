import type {
  LarkBotInfo,
  LarkChatMember,
  LarkChatMessagesInput,
  LarkChatMessage,
  LarkMessageResult,
  LarkCardService
} from '../api/client.js';
import type { ArtifactClient } from '../delivery/artifact-delivery.js';
import type { ReplyPolish } from '../delivery/reply-polish.js';
import { type LarkAgentSessionBinding, TurnAuthority } from '../../agent-host/turn-authority.js';
import type { ExplicitFinalContext } from '../delivery/explicit-final.js';
import type { LarkGroupManager } from '../groups/management.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { TaskResultRepositories } from '../../tasks/results.js';
import type {
  SessionRepository,
  TaskRepository,
  ChannelMappingRepository,
  CollaborationScope,
  PolicyAction,
  PolicyDecision,
  ConfigRepository
} from '@dutydeck/shared';
import type { LarkTeamContextReader } from '../participation/team-context.js';
import type { ToolOperation } from './helpers.js';

export interface LarkGroupToolClient {
  getBotInfo(): Promise<LarkBotInfo>;
  listChatMembers(input: { chatId: string; memberTypes?: Array<'user' | 'bot'>; pageSize?: number; pageToken?: string }): Promise<{ items: LarkChatMember[]; hasMore: boolean; pageToken?: string; securityLimited: boolean }>;
  listChatMessages(input: LarkChatMessagesInput): Promise<{ items: LarkChatMessage[]; hasMore: boolean; pageToken?: string }>;
  getMessage(messageId: string): Promise<LarkChatMessage>;
  getMessageItems(messageId: string): Promise<LarkChatMessage[]>;
  sendText(input: { chatId: string; text: string; idempotencyKey?: string; retry?: boolean }): Promise<LarkMessageResult>;
  replyText(input: { messageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string; retry?: boolean }): Promise<LarkMessageResult>;
  uploadFile?: ArtifactClient['uploadFile']; uploadImage?: ArtifactClient['uploadImage'];
  sendFile?: (input: { chatId: string; fileKey: string; idempotencyKey: string }) => Promise<LarkMessageResult>;
  sendImage?: (input: { chatId: string; imageKey: string; idempotencyKey: string }) => Promise<LarkMessageResult>;
  replyFile?: (input: { messageId: string; replyInThread?: boolean; fileKey: string; idempotencyKey: string }) => Promise<LarkMessageResult>;
  replyImage?: (input: { messageId: string; replyInThread?: boolean; imageKey: string; idempotencyKey: string }) => Promise<LarkMessageResult>;
  send?: LarkCardService['send']; reply?: LarkCardService['reply']; update?: LarkCardService['update'];
  readDocument?(url: string): Promise<{ url: string; title?: string; text: string }>;
}

export interface LarkAgentToolsOptions {
  polishReply?: ReplyPolish;
  /** --final 的结果卡显示本地图片；缺省时图片保持文字。 */
  resultImages?: import('../delivery/result-images.js').LarkResultImageUploads;
  authorizeTool?: (sessionId: string, action: 'group_tools.read' | 'group_tools.discover' | 'group_tools.send' | 'memory') => Promise<{ actorId: string } | void>;
  /** Local previews must not request external grants or mutate authorization state. */
  previewTool?: LarkAgentToolsOptions['authorizeTool'];
  previewWork?: (sessionId: string, actorId: string) => Promise<boolean>;
  previewCollaboration?: (binding: LarkAgentSessionBinding, actorId: string) => Promise<boolean>;
  workbenchTask?: (sessionId: string) => { taskId: string; attemptId?: string; actorId?: string } | undefined;
  /** 宿主接了定时任务：Agent 可以替这一轮发起人建计划（发确认卡，对方点「启用」才开始），见 lark/agent-tools/request-routes.ts。 */
  scheduleRequests?: boolean;
  /** 定时或自动续作触发的一轮：不给代设定时任务的入口，免得每次到点又建一个。 */
  automatedTask?: (taskId: string) => boolean;
  finalTaskContext?: (binding: LarkAgentSessionBinding, task: { taskId: string; attemptId: string }) => Promise<ExplicitFinalContext | undefined>;
  groupManager?: LarkGroupManager;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof globalThis.fetch;
  clientFactory?: (config: StoredLarkConfig) => LarkGroupToolClient;
  pollIntervalMs?: number;
  groupToolsCommand?: string;
  /** send-file 不能发的实例内部目录（数据库所在的数据目录）。 */
  artifactPrivatePaths?: readonly string[];
  /** history list/show：只读会话、任务、执行账本和结果卡映射（显式最终答复的路由）。 */
  history?: TaskResultRepositories & { sessions: Pick<SessionRepository, 'list'>; tasks: Pick<TaskRepository, 'listBySession'>; channelMappings: Pick<ChannelMappingRepository, 'list'> };
  /** history recall；群协作集成尚未就绪时返回 undefined。 */
  conclusions?: () => Pick<import('../conclusions/service.js').LarkConclusions, 'search'> | undefined;
  /** team-memory；团队记忆尚未就绪时返回 undefined。 */
  teamMemory?: () => import('./team-memory.js').AgentTeamMemory | undefined;
  /** group team-search；群协作集成尚未就绪时返回 undefined。 */
  teamSearch?: () => { reader: Pick<LarkTeamContextReader, 'read' | 'authorize' | 'scorer'>; available(scope: CollaborationScope, readOnly?: boolean): Promise<boolean> } | undefined;
  /** 本群有没有已开始的待办巡检，可以接收话题收尾时没记录的后续。 */
  canProposeFollowups?(scope: CollaborationScope): Promise<boolean>;
  /** Stored Lark sessions are explicitly legacy_unmanaged during WP1b. */
  executionPolicy?: {
    integrationMode: 'legacy_unmanaged';
    authorize(boundary: 'group_tools', action: PolicyAction): Promise<PolicyDecision>;
  };
}

export type ToolContext = LarkAgentSessionBinding & { config: StoredLarkConfig; client: LarkGroupToolClient };

export interface AgentGroupPeer { appId: string; name: string; agentId?: string; memberId: string; openId?: string }
export interface AgentGroupMember { name: string; memberId: string; openId?: string }
export interface AgentGroupMessage {
  messageId: string;
  messageType: string;
  createTime: string;
  sender: LarkChatMessage['sender'];
  content: string;
  mentions: LarkChatMessage['mentions'];
  deleted: boolean;
  updated: boolean;
  threadId?: string;
}
export interface AgentGroupMessagesResult {
  chatId: string;
  messages: AgentGroupMessage[];
  cursor?: string;
  timedOut?: boolean;
  scanned?: number;
  truncated?: boolean;
}
export interface HistoryTaskInput { taskId?: string; field?: string; offset?: number; length?: number; cursor?: string }
export interface AgentToolsReaderContext {
  configs: ConfigRepository;
  options: Pick<LarkAgentToolsOptions, 'history' | 'workbenchTask' | 'teamSearch'>;
  context(token: string | undefined, action: 'group_tools.read' | 'group_tools.discover' | 'group_tools.send'): Promise<ToolContext>;
  authorized<T>(context: ToolContext, operation: ToolOperation, action: () => Promise<T>): Promise<T>;
  clientFor(config: StoredLarkConfig): LarkGroupToolClient;
  identityFor(config: StoredLarkConfig): Promise<LarkBotInfo>;
  assertMessageScope(context: ToolContext, message: LarkChatMessage, reply?: boolean): Promise<void>;
}

export interface AgentToolsWriterContext extends AgentToolsReaderContext {
  capabilities: TurnAuthority;
  options: LarkAgentToolsOptions;
  pollIntervalMs: number;
}
