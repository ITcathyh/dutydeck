import type { LarkTaskDashboardView } from '../workflow/task-dashboard.js';
import type { SessionAutomationService } from '../../automation/session-automation.js';
import type { FollowupPatrols } from '../../followup/patrol.js';
import type { NodeChatTasks } from '../../nodes/chat-tasks.js';
import type { UsageLedger } from '../../usage/ledger.js';
import type { LarkCardActionState, LarkCardActionValue, LarkCardCapabilities } from '../../bots/card/card-actions.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import type { LarkCoordinatorDispatch } from '../coordinator/dispatch.js';
import type { LarkQuotaResume } from '../coordinator/quota-resume.js';
import type { LarkCommandCapabilities } from '../commands/commands.js';
import type { LarkCommandPrompt, LarkRelaunchAction } from '../coordinator/core.js';
import type { LarkGroup, LarkTask } from '../coordinator/coordinator.js';
import type { LarkGroupManager } from '../groups/management.js';
import type { LarkGroupParticipation } from '../participation/group-participation.js';
import type { LarkMessageEvent, LarkRuntime, ListenerLog } from '../listener/listener.js';
import type { LarkMemoryPipeline } from '../../memory/pipeline.js';
import type { LarkMemoryStore } from '../../memory/store.js';
import type { LarkLaunchOptions } from '../session/new-session.js';
import type { LarkCardService, LarkMessageResult } from '../api/client.js';
import type { LarkChatModeResolver } from '../session/resolver.js';
import type { LarkTaskInbox } from '../inbox/task-inbox.js';
import type { LarkWorkbench } from '../workflow/workbench.js';
import type { LarkWorkflowInteractions } from '../workflow/interactions.js';
import type { ButtonResult, ButtonSource } from './button-context.js';
import type { CommandContext } from './command-context.js';
import type { ChannelMappingRepository, ConfigRepository, PolicyAction, Session, StoredLarkConfig, TaskRecord } from '@dutydeck/shared';

export interface SharedHandlerServices {
  cardMappings: ChannelMappingRepository;
  currentTurnInterruptDenial: LarkCoordinatorDispatch['currentTurnInterruptDenial'];
  steerQueuedTurn: LarkCoordinatorDispatch['steerQueuedTurn'];
  groupManager: LarkGroupManager | undefined;
  handleAction(value: unknown, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  inbox: LarkTaskInbox;
  isDeferredTask(sessionId: string, taskId: string): Promise<boolean>;
  isOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string, sessionId?: string, taskRequesterOpenId?: string, action?: PolicyAction): Promise<boolean>;
  isRepairOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string): Promise<{ allowed: boolean; reason?: 'managed_group_denied' | 'unconfigured' | 'unauthorized' | undefined }>;
  log: ListenerLog;
  memory: LarkMemoryStore | undefined;
  runtime: LarkRuntime;
  service: LarkCardService;
  tasks: Map<string, LarkTask>;
  automation: SessionAutomationService | undefined;
  participation: LarkGroupParticipation | undefined;
  nodeTasks: NodeChatTasks | undefined;
  store: ConfigRepository;
  workbench: LarkWorkbench | undefined;
}

export interface CommandServices extends SharedHandlerServices {
  absorbQueuedTask(task: LarkTask, markdown: string, statusLabel: string, actorId?: string): Promise<boolean>;
  botOpenId: string | undefined;
  cancelSessionQuotaResume: LarkQuotaResume['cancelForSession'];
  cancelPreparingTurns(group: LarkGroup, senderOpenId: string | undefined): Promise<number>;
  cancelUndeliveredRetries(group: LarkGroup): void;
  clearAcknowledgementReaction(task: Pick<LarkTask, 'event' | 'acknowledgement'>): Promise<void>;
  closedScopeSessions(config: StoredLarkConfig, event: LarkMessageEvent, scopeId: string): Promise<{ session: Session; firstTaskId: string; closedAt: string; approximate: boolean; title: string }[]>;
  describeChatStatus(config: StoredLarkConfig, sessionId: string | undefined, latestTask: LarkTask | undefined, chatId: string, chatType: string): Promise<string>;
  groups: Map<string, LarkGroup>;
  handle(event: LarkMessageEvent, config: StoredLarkConfig, recovering?: boolean, adopted?: boolean): Promise<void>;
  isGrantOperatorAllowed(config: StoredLarkConfig, operatorOpenId: string | undefined, chatId: string, action: PolicyAction): Promise<boolean>;
  isInterruptOperatorAllowed(config: StoredLarkConfig, operatorOpenId: string | undefined, chatId: string, sessionId: string | undefined, taskRequesterOpenId: string | undefined): Promise<boolean>;
  isStaticOperatorAllowed(config: StoredLarkConfig, operatorOpenId?: string, chatId?: string): Promise<boolean>;
  isTaskOperatorAllowed(config: StoredLarkConfig, event: LarkMessageEvent, target: { id: string; sessionId: string }, action?: PolicyAction): Promise<boolean>;
  larkTaskOrigin(config: StoredLarkConfig, chatId: string, target: { id: string; sessionId: string }): Promise<{ requester?: string; title: string; startedAt?: number; confirmation?: boolean } | undefined>;
  newSessionHandoff(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string | undefined, tasks: TaskRecord[], note: string, nativeContextCopied?: boolean, publishedOnly?: boolean): Promise<string>;
  pickRetryableRuntimeTask(tasks?: TaskRecord[]): TaskRecord | undefined;
  pinSwitchedSession(config: StoredLarkConfig, session: Session): Promise<boolean>;
  preparingTurn(task: LarkTask): boolean;
  replyForkList(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string | undefined, reply: CommandContext['replyCard']): Promise<void>;
  requesterOnlyReason(config: StoredLarkConfig, requesterOpenId: string | undefined, operation: string, interrupting?: boolean): string;
  requireExecution(boundary: 'listener' | 'session' | 'high_risk', action: PolicyAction): Promise<void>;
  restoreRetryPrompt(config: StoredLarkConfig, event: LarkMessageEvent, target: { id: string; sessionId: string }): Promise<LarkCommandPrompt | undefined>;
  retireScopeSession(group: LarkGroup, config: StoredLarkConfig, event: LarkMessageEvent, scopeId: string): Promise<{ retired: boolean; retained: boolean }>;
  sessionFor(group: LarkGroup, config: StoredLarkConfig, chatId: string, chatType: string, scopeId: string): Promise<Session>;
  taskDisplayPrompt(config: StoredLarkConfig, chatId: string, sessionId: string, task: { id: string; prompt: string }): Promise<string>;
  taskTitle(task: LarkTask, prompt?: string, titleConfig?: StoredLarkConfig): string;
  validateNewSession(config: StoredLarkConfig, event: LarkMessageEvent, options: LarkLaunchOptions): Promise<LarkLaunchOptions>;
  memoryOptions: { store: LarkMemoryStore; pipeline?: LarkMemoryPipeline } | undefined;
  usage: Pick<UsageLedger, 'describe'> | undefined;
}

export interface ButtonServices extends SharedHandlerServices {
  followups: Pick<FollowupPatrols, 'act'> | undefined;
  teamMemory: import('../integration/team-memory.js').LarkTeamMemory | undefined;
  forkCommandServices(): CommandServices;
  forkReviewPlan: import('../coordinator/routing.js').LarkSessionRouting['forkReviewPlan'];
  capabilitiesForTask(task: LarkTask): LarkCardCapabilities;
  continueInPlaceAction(taskId: string, turn: number | undefined, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  handleDetailLogin(operator: string | undefined, source: ButtonSource | undefined, target: { taskId: string; turn?: number }): Promise<ButtonResult>;
  interruptedTurnAction(action: 'replay_turn' | 'abandon_turn', taskId: string, turn: number | undefined, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  pushTaskError(task: LarkTask, message: string): void;
  queuedSteerCapabilities: LarkCoordinatorDispatch['queuedSteerCapabilities'];
  refreshResultVerification(task: LarkTask, config: StoredLarkConfig): Promise<void>;
  quotaResumeAction: LarkQuotaResume['action'];
  suggestionAction: import('../coordinator/suggestions.js').LarkSuggestions['action'];
  relaunchCardAction(action: LarkRelaunchAction, taskId: string, turn: number | undefined, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  retryInFlight: Set<string>;
  runTurn(task: LarkTask): Promise<void>;
  scheduleResultDaily(parsed: LarkCardActionValue, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  submitResultFollowUp(parsed: LarkCardActionValue, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  unknownTaskAction(action: 'resolve_retry' | 'resolve_completed' | 'resolve_failed', taskId: string, turn: number | undefined, target: string | undefined, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult>;
  verificationView(task: LarkTask, config: StoredLarkConfig, state: LarkCardActionState, changedCode?: boolean): Promise<{ element?: LarkCardElement; canRun: boolean; capabilities: Pick<LarkCardCapabilities, 'canVerify' | 'verificationSuggestion'> }>;
  verifyInFlight: Set<string>;
  commandAllowlisted(config: StoredLarkConfig, chatType: string, chatId: string, operatorOpenId: string | undefined, sessionId?: string): Promise<boolean>;
  currentAccess(config: StoredLarkConfig, chatId: string, chatType: string, actor: string, action: PolicyAction, sessionId?: string, requester?: string): Promise<boolean>;
  executeRepairFlight(config: StoredLarkConfig, appId: string, messageId: string): Promise<void>;
  larkRouteCapabilities(): LarkCommandCapabilities;
  reconcileConfig: StoredLarkConfig | undefined;
  refreshResultFeedback(config: StoredLarkConfig, requestId: string): Promise<void>;
  refreshResultMemory(task: LarkTask, config: StoredLarkConfig): Promise<void>;
  repairInFlight: Set<string>;
  queuePrivateTaskDashboard(appId: string, messageId: string, refresh: (isCurrent: () => boolean) => Promise<void>): void;
  /** 正在批量作答的任务列表卡（appId:messageId）。 */
  taskAnswerSubmissions: Set<string>;
  taskDashboard(event: LarkMessageEvent, config: StoredLarkConfig, page: number, view?: LarkTaskDashboardView, openRequest?: string, results?: string): Promise<Record<string, any>[]>;
  workflows: LarkWorkflowInteractions;
}

export interface WorkflowServices {
  workflows: LarkWorkflowInteractions;
  chatModeResolver: LarkChatModeResolver | undefined;
  workflowReply(event: LarkMessageEvent, config: StoredLarkConfig, markdown: string, options?: { elements?: LarkCardElement[]; failed?: boolean; taskName?: string }): Promise<LarkMessageResult>;
  saveTaskDashboardOrigin(config: StoredLarkConfig, card: { messageId: string }, event: LarkMessageEvent): Promise<void> | undefined;
  taskDashboard(event: LarkMessageEvent, config: StoredLarkConfig, page: number, view?: LarkTaskDashboardView, openRequest?: string): Promise<Record<string, any>[]>;
  expiredAskPrompt(error: unknown, answer: string): string | undefined;
}
