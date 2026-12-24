import { verificationContributor } from './verification.js';
import { gitStatusContributor } from './git-status.js';
import { turnDiffContributor } from './turn-diff.js';
import { groupContextContributor } from './group-context.js';
import { memoryContributor } from './memory.js';
import { teamMemoryContributor } from './team-memory.js';
import { scenarioContributor } from './scenario.js';
import { versionsContributor } from './prompt-versions.js';
import type { TerminalState } from '../../coordinator/terminal-plan.js';
import type { TurnContext, TurnPrompt, TurnReceipt, TurnResult } from './types.js';

export function createTurnContributors(context: TurnContext) {
  const prompt: TurnPrompt = {
    groupInstructions: '',
    get scenarioRecall() { return context.task.scenarioRecall; },
  };
  const review = Boolean(context.task.matterLineage?.review || context.task.inbox?.lineage?.review);
  const group = groupContextContributor(context, prompt, review);
  const materialContext = review ? { ...context, options: { store: context.options.store } } : context;
  const memory = memoryContributor(materialContext, prompt);
  const teamMemory = teamMemoryContributor(materialContext, prompt);
  const scenario = scenarioContributor(materialContext, prompt);
  const versions = versionsContributor(context, prompt);
  const verification = verificationContributor(context);
  const git = gitStatusContributor(context);
  const diff = turnDiffContributor(context);

  // 每个阶段按表中顺序执行；订阅回调使用创建它的那一轮的贡献者。
  return {
    prompt,
    beforeCard: scenario.beforeCard,
    readContext: group.readContext,
    async preparePrompt() {
      await memory.preparePrompt();
      await teamMemory.preparePrompt();
      await scenario.preparePrompt();
      await versions.preparePrompt();
    },
    async captureWorkspace() {
      await verification.captureWorkspace();
      await git.captureWorkspace();
    },
    freezeRequest: versions.freezeRequest,
    async accepted(receipt: TurnReceipt) {
      const write = versions.accepted(receipt);
      if (write) await write;
      await scenario.accepted(receipt);
      group.accepted(receipt);
    },
    attached: memory.attached,
    settling: group.settling,
    planDelivery: verification.planDelivery,
    async inspectResult(state: TerminalState) {
      const result: TurnResult = { changedCode: false, capabilities: {} };
      await git.inspectResult(state, result);
      await verification.inspectResult(state, result);
      return result;
    },
    async resultElements(state: TerminalState, result: TurnResult, workspace?: string) {
      await git.decorateResult(state, result, workspace);
      await diff.decorateResult(state, result);
      // Reads are ordered git then diff; card layout is verification, diff, git.
      return [result.verification, result.diff, result.gitStatus, state === 'completed' && context.event.scenario ? await scenario.handoffButton() : undefined].filter(element => element !== undefined);
    },
    afterDelivery(state: TerminalState, runtimeTaskId?: string) {
      verification.afterDelivery();
      memory.afterDelivery(state, runtimeTaskId);
    },
  };
}
