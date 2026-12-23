import { createRelayContinuationChecker } from '../relay/routes.js';
import { LeaderDelegationService } from '../work/leader-delegation.js';
import { LeaderModeService } from '../work/leader-mode.js';
import { sha256Hex } from '../platform/hash.js';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { parseLarkSourceId, workPlanConfirmationRequired } from '@dutydeck/shared';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorkItemService } from '../work/work-items.js';
import { WorkItemInteractions } from '../work/work-item-interactions.js';
import { readLarkConfig } from '../bots/config.js';
import { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import type { createAutomationIntegration } from '../lark/integration/automation.js';
import { createRelayAskStore } from '../relay/ask-store.js';
import { RelayAskBroker } from '@dutydeck/relay';
import type { ComposeContext } from './context.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
import type { UsageLedger } from '../usage/ledger.js';

export function composeWork({ repos, config, env, log, lifecycle, channel }: ComposeContext,
  runtime: DutydeckRuntime, groupManager: LarkGroupManager, workbenchHttp: ReturnType<typeof createWorkbenchFetch>,
  automationIntegration: ReturnType<typeof createAutomationIntegration>, usageLedger: UsageLedger) {
  const { LarkWorkbench, authorizeWorkItemAgent, authorizeWorkItemInteraction, leaderOriginMessage } = channel;
  const loopLog = { warn: (details: Record<string, unknown>, message: string) => log.warn(details, message) };
  const authorizeWorkAgent = (sessionId: string, actorId: string, agentId: string) => authorizeWorkItemAgent(repos, groupManager, automationIntegration.authorize, sessionId, actorId, agentId);
  const workbench = new LarkWorkbench(repos, runtime, () => workItems, () => workInteractions, automationIntegration.authorize, { env, authorizeAgent: authorizeWorkAgent, groups: groupManager,
    leaderDecisions: workId => leaderMode.decisions(workId), log: { warn: (...args: any[]) => log.warn(...args as [unknown, string]) } });
  lifecycle.register('workbench', () => workbench.close());
  const workItems: WorkItemService = new WorkItemService({ repositories: repos, runtime, authorize: automationIntegration.authorize, authorizeAgent: authorizeWorkAgent,
    requireConfirmation: workPlanConfirmationRequired, log: loopLog,
    prepareDelivery: (sessionId, id, key) => workbench.prepareDelivery(sessionId, id, key), deliver: item => workbench.deliver(item),
    // Leader 模式目标的新请求先排上代判，再按代判后的可见请求刷新卡片。
    notify: (item, actorId) => { leaderMode.observe(item); return workbench.notify(item, actorId); },
    stepContext: (item, definition) => leaderMode.reviewContext(item, definition), answered: (workId, entry) => leaderMode.answered(workId, entry),
    // 多份对比：没指定命令时用话题所属机器人配置的验证命令；临时命令与直接操作终端同一道权限。
    defaultVerificationCommand: async parent => {
      const appId = parent.source === 'lark' ? parseLarkSourceId(parent.sourceId).appId : undefined;
      return appId ? (await readLarkConfig(repos.config, appId))?.verificationCommand : undefined;
    },
    authorizeCommand: (sessionId, actorId) => authorizeInteraction(sessionId, actorId, 'terminal.write'),
    admitWork: (parent, workId, actor) => usageLedger.admitWorkItem(parent, workId, actor) });
  lifecycle.register('workItems', () => workItems.close());
  const delegations = new LeaderDelegationService({ repositories: repos, runtime, work: workItems, authorizeAgent: authorizeWorkAgent, leaderMessage: leaderOriginMessage,
    prepareDelivery: (sessionId, id, key) => workbench.prepareDelivery(sessionId, id, key), notice: (...args) => workbench.notice(...args),
    log: { warn: (details, message) => log.warn(details, message) } });
  lifecycle.register('delegations', () => delegations.close());
  const relayBroker = new RelayAskBroker({
    async publish(sessionId, input) {
      await runtime.publishSessionEvent(sessionId, 'text', {
        text: input.text,
        relay: input.kind,
        ...(input.handledBy ? { handledBy: input.handledBy } : {}),
        ...(input.askId ? { askId: input.askId } : {})
      }, input.eventId);
    }
  }, createRelayAskStore(repos.config));
  const relayContinuation = createRelayContinuationChecker(runtime, async sessionId => (await groupManager.authorizeSession(sessionId, 'turn.append', false, false, { propagateRefreshErrors: true }))?.allowed !== false);
  const authorizeInteraction = (sessionId: string, actorId: string, action: 'high_risk.execute' | 'terminal.write' | 'terminal.read') => authorizeWorkItemInteraction(repos, groupManager, sessionId, actorId, action, env, workbenchHttp.fetch);
  const workInteractions: WorkItemInteractions = new WorkItemInteractions(workItems, runtime, relayBroker, authorizeInteraction, () => leaderMode);
  const leaderMode: LeaderModeService = new LeaderModeService({ repositories: repos, runtime, work: () => workItems, interactions: () => workInteractions, broker: relayBroker, authorizeAgent: authorizeWorkAgent, authorizeInteraction, leaderMessage: leaderOriginMessage,
    resolveGroupConfig: (bot, chatId) => groupManager.resolved(bot, chatId),
    workspaceRoot: join(tmpdir(), 'dutydeck-leader', sha256Hex(resolve(config.databaseUrl)).slice(0, 16)), log: { warn: (details, message) => log.warn(details, message) } });
  lifecycle.register('leaderMode', () => leaderMode.close());
  lifecycle.register('relayClose', () => relayBroker.close(), false);
  lifecycle.register('relayFlush', () => relayBroker.flush(), false);
  const startDelegations = () => { void delegations.start().catch(error => log.warn({ error }, 'Leader 模式规划恢复失败')); };
  return { workbench, workItems, delegations, workInteractions, relayBroker, relayContinuation,
    start: { workItems: () => workItems.start(), delegations: startDelegations } };
}
