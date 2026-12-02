import type { deriveBotView } from '../bot-view';
import type { useBotQueries } from '../useBotQueries';
import { leaderUnavailableReason, maxLeaderWorkers } from '../bot-draft';
import { ReplyPolishSettings } from '../ReplyPolishSettings';
import { ReactionTriggerSetting } from '../ReactionTriggerSetting';
import { botDetailFields } from '../../../settings/settings-search';
import type { Agent, LarkBotConfig } from '../../../api';
import type { BotDraft } from '../../draft-store';
import { Field, Input, Select } from '../../../ui/primitives';

export function LeaderSection({ currentDraft, updateCurrentDraft, agents, activeBot, activeAppId, view, queries }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
  agents: Agent[];
  activeBot: LarkBotConfig;
  activeAppId: string | undefined;
  view: ReturnType<typeof deriveBotView>;
  queries: ReturnType<typeof useBotQueries>;
}) {
  const { leaderEnabled, leaderError, enableGroupToolsOnSave, agentName, toggleLeaderMode } = view;
  const { leaderSkillOptions } = queries;
  return (
    <>
      <div className="space-y-3">
        <div>
          <div className="flex items-center gap-3">
            <span className="text-caption font-medium text-secondary">执行方式</span>
            <label className="relative ml-auto inline-flex min-h-11 cursor-pointer items-center gap-2 text-caption font-medium text-primary">
              {botDetailFields.executionMode.label}
              <input type="checkbox" role="switch" id={botDetailFields.executionMode.anchor} checked={leaderEnabled}
                aria-describedby={`bot-execution-mode-hint${leaderError ? ' bot-leader-error' : ''}${enableGroupToolsOnSave ? ' bot-leader-group-tools-note' : ''}`}
                onChange={e => toggleLeaderMode(e.target.checked)} className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"/>
              <span aria-hidden="true" className="relative h-5 w-9 rounded-full bg-neutral-solid transition-colors peer-checked:bg-inverse peer-checked:after:translate-x-4 peer-focus-visible:ring-2 peer-focus-visible:ring-focus-ring after:absolute after:left-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-surface after:shadow-card after:transition-transform"/>
            </label>
          </div>
          <p id="bot-execution-mode-hint" className="text-caption text-subtle">
            开启后，默认 Agent 负责接话，Leader 拆解任务、交给 Worker 执行并验收。群聊计划需要点「开始执行」，私聊计划直接开始。关闭时，默认 Agent 直接处理任务。
          </p>
          {enableGroupToolsOnSave && <p id="bot-leader-group-tools-note" className="mt-1.5 text-caption text-secondary">保存后也会开启群工具，允许 Agent 读取群聊内容。</p>}
          {leaderError && <p id="bot-leader-error" role="alert" className="mt-1.5 text-caption text-warning">{leaderError}</p>}
        </div>
        {leaderEnabled && (
          <details key={activeBot.appId} className="rounded-lg border border-subtle p-3">
            <summary className="cursor-pointer text-caption font-medium text-secondary">
              高级设置
              <span className="ml-2 text-subtle">Leader：{agentName(currentDraft.leaderAgentId) || '未选择'}。Worker：{currentDraft.workerAgentIds.map(agentName).join('、') || '未选择'}。</span>
            </summary>
            <div className="mt-3 space-y-3">
              <div>
                <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-leader-agent">
                  {botDetailFields.leaderAgentId.label}
                </label>
                <Select
                  id="bot-leader-agent"
                  value={currentDraft.leaderAgentId}
                  onChange={e => updateCurrentDraft({ leaderAgentId: e.target.value })}
                >
                  <option value="">选择 Leader Agent</option>
                  {agents.filter(agent => !leaderUnavailableReason(agent, activeBot)).map(agent => (
                    <option key={agent.id} value={agent.id}>{agent.name}</option>
                  ))}
                  {/* 已选的 Leader 被删或不能用时照样列出，否则下拉框显示空选项、保存却被拒。 */}
                  {currentDraft.leaderAgentId && !agents.some(agent => agent.id === currentDraft.leaderAgentId && !leaderUnavailableReason(agent, activeBot)) && (
                    <option value={currentDraft.leaderAgentId}>{currentDraft.leaderAgentId}（不可用，请重选）</option>
                  )}
                </Select>
                <p className="mt-1.5 text-caption text-subtle">
                  ACP Agent 以 deny-all 规划。终端模式 Agent 以完全信任规划和验收，「不改文件」只靠提示词约束；机器人为完全信任、且该 Agent 在 DUTYDECK_AGENTS_JSON 里设为 full-trust 时才可选。
                </p>
              </div>
              <fieldset>
                <legend id={botDetailFields.workerAgentIds.anchor} tabIndex={-1} className="mb-1.5 block text-caption font-medium text-secondary">{botDetailFields.workerAgentIds.label}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {/* 已删除的 Worker 也列出来，否则取消不掉，保存一直被拒。 */}
                  {[...agents, ...currentDraft.workerAgentIds.filter(id => !agents.some(agent => agent.id === id)).map(id => ({ id, name: `${id}（已不存在）` }))].map(agent => (
                    <label key={agent.id} className="flex items-center gap-2 text-caption">
                      <input
                        type="checkbox"
                        checked={currentDraft.workerAgentIds.includes(agent.id)}
                        disabled={currentDraft.workerAgentIds.length >= maxLeaderWorkers && !currentDraft.workerAgentIds.includes(agent.id)}
                        onChange={e => updateCurrentDraft({ workerAgentIds: e.target.checked ? [...currentDraft.workerAgentIds, agent.id] : currentDraft.workerAgentIds.filter(id => id !== agent.id) })}
                        className="rounded border-default text-action focus:ring-action"
                      />
                      <span>{agent.name}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <Field htmlFor={botDetailFields.leaderSkill.anchor} label={botDetailFields.leaderSkill.label} hint="技能名、「插件名/技能名」，或 SKILL.md（或它所在目录）的绝对路径；候选来自技能目录，放在别处的指引直接填绝对路径。留空使用内置规则。找不到或重名时 Leader 不会运行，并在话题里说明。">
                <Input
                  list="bot-leader-skill-options"
                  value={currentDraft.leaderSkill}
                  onChange={e => updateCurrentDraft({ leaderSkill: e.target.value })}
                  placeholder="可选，例如：leader"
                  autoComplete="off"
                />
                <datalist id="bot-leader-skill-options">
                  {leaderSkillOptions.map(skill => (
                    <option key={skill.value} value={skill.value}>{skill.name}</option>
                  ))}
                </datalist>
              </Field>
            </div>
          </details>
        )}
      </div>

      <div className="space-y-1.5">
        <label className="flex items-center gap-2 text-caption">
          <input
            type="checkbox"
            id={botDetailFields.adhdMode.anchor}
            checked={currentDraft.adhdMode}
            onChange={e => updateCurrentDraft({ adhdMode: e.target.checked })}
            className="rounded border-default text-action focus:ring-action"
          />
          <span>{botDetailFields.adhdMode.label}</span>
        </label>
        <p className="text-caption text-subtle">
          回复第一行就给结论或要你做的事，多步骤编号，列表不超过 5 项，结尾只留一个下一步，不写开场白和客套话。规则改编自 i-have-adhd，保存后从下一轮任务开始生效。
        </p>
      </div>

      <ReplyPolishSettings appId={activeAppId} agents={agents} value={currentDraft} onChange={updateCurrentDraft}/>
      <ReactionTriggerSetting value={currentDraft.reactionTriggerEmoji} onChange={reactionTriggerEmoji => updateCurrentDraft({ reactionTriggerEmoji })}/>
    </>
  );
}
