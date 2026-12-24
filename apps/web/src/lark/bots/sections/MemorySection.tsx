import type { useBotQueries } from '../useBotQueries';
import { teamMemoryNotice } from '@dutydeck/shared';
import { formatMemoryTime } from '../bot-draft';
import { OptionalModelOverrides } from '../../../agents/OptionalModelOverrides';
import type { Agent, LarkBotConfig } from '../../../api';
import type { BotDraft } from '../../draft-store';
import { Banner, Field, Input, Select } from '../../../ui/primitives';
import { botDetailFields } from '../../../settings/settings-search';

export function MemorySection({ currentDraft, updateCurrentDraft, agents, activeBot, activeAppId, queries }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
  agents: Agent[];
  activeBot: LarkBotConfig;
  activeAppId: string | undefined;
  queries: ReturnType<typeof useBotQueries>;
}) {
  const { memoryStatusQuery, teamStatusQuery } = queries;
  const organizer = teamStatusQuery.data?.organizer;
  const organizerChanged = currentDraft.teamMemoryAgentId !== (activeBot.teamMemoryAgentId ?? '');
  return (
    <>
      <div className="space-y-3 border-t border-subtle pt-4">
        <h4 className="text-caption font-semibold text-primary">会话记忆</h4>
        <label className="flex items-center gap-2 text-caption">
          <input
            type="checkbox"
            checked={currentDraft.memoryEnabled}
            onChange={e => updateCurrentDraft({ memoryEnabled: e.target.checked })}
            className="rounded border-default text-action focus:ring-action"
          />
          <span>启用会话记忆</span>
        </label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={currentDraft.busyTriage} onChange={e => updateCurrentDraft({ busyTriage: e.target.checked })}/>忙时先判断</label>
        <p className="text-xs text-muted">执行中先用群判定模型分辨进度、补充与控制操作；默认关闭。</p>
        <label className="flex items-center gap-2"><input type="checkbox" checked={currentDraft.steerOwnMessages} onChange={e => updateCurrentDraft({ steerOwnMessages: e.target.checked })}/>执行中自己再发的话直接送进当前任务</label>
        <p className="text-xs text-muted">任务执行中，发起人自己再发的普通文字直接送进当前这一轮，不经过模型判断；送不进去时照常排队。默认关闭。</p>
        <label className="flex items-center gap-2"><input type="checkbox" checked={currentDraft.botLoopGuard} onChange={e => updateCurrentDraft({ botLoopGuard: e.target.checked })}/>机器人互聊门禁</label>
        <p className="text-xs text-muted">同一话题连续 3 轮由机器人触发后，等真人发言才继续响应；默认关闭。</p>
        <OptionalModelOverrides key={activeAppId} initiallyExpanded={Boolean(currentDraft.decisionAgentId || currentDraft.decisionModel || currentDraft.responseAgentId || currentDraft.responseModel || activeBot.decisionAgentId || activeBot.decisionModel || activeBot.responseAgentId || activeBot.responseModel)}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="群判定 Agent" hint="留空沿用记忆 Agent，再回落默认 Agent。">
            <Select aria-label="群判定 Agent" value={currentDraft.decisionAgentId} onChange={e => updateCurrentDraft({ decisionAgentId: e.target.value })}>
              <option value="">沿用记忆或默认 Agent</option>
              {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </Select>
          </Field>
          <Field label="群判定模型" hint="留空沿用记忆模型，再回落默认模型。">
            <Input aria-label="群判定模型" value={currentDraft.decisionModel} onChange={e => updateCurrentDraft({ decisionModel: e.target.value })} placeholder="沿用记忆或默认模型"/>
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="群回复 Agent" hint="留空沿用记忆 Agent，再回落默认 Agent。">
            <Select aria-label="群回复 Agent" value={currentDraft.responseAgentId} onChange={e => updateCurrentDraft({ responseAgentId: e.target.value })}>
              <option value="">沿用记忆或默认 Agent</option>
              {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </Select>
          </Field>
          <Field label="群回复模型" hint="留空沿用记忆模型，再回落默认模型。">
            <Input aria-label="群回复模型" value={currentDraft.responseModel} onChange={e => updateCurrentDraft({ responseModel: e.target.value })} placeholder="沿用记忆或默认模型"/>
          </Field>
        </div>
        </OptionalModelOverrides>
        {currentDraft.memoryEnabled && (
          <>
            <label className="flex items-center gap-2 text-caption">
              <input
                type="checkbox"
                checked={currentDraft.memoryAutoExtract}
                onChange={e => updateCurrentDraft({ memoryAutoExtract: e.target.checked })}
                className="rounded border-default text-action focus:ring-action"
              />
              <span>自动提取与整理</span>
            </label>
            <Field label="群记忆范围" hint={currentDraft.groupMemoryScope === 'per-group'
              ? '各群记忆互不可见：A 群里记下的内容不会出现在 B 群。切换不会迁移或删除已有记忆：原来各群共用的那份保留不动、暂时不再读取，切回「各群共用」后继续使用。'
              : '各群共用同一份记忆：A 群里记下的内容，B 群也能看到。选「每个群各自一份」后各群记忆互不可见；切换不会迁移或删除已有记忆。外部群不受这项影响，固定只用本群自己的记忆。'}>
              <Select aria-label="群记忆范围" value={currentDraft.groupMemoryScope} onChange={e => updateCurrentDraft({ groupMemoryScope: e.target.value === 'per-group' ? 'per-group' : 'shared' })}>
                <option value="shared">各群共用一份（默认）</option>
                <option value="per-group">每个群各自一份（各群记忆互不可见）</option>
              </Select>
            </Field>
            <Field label="Claude 自带记忆（群聊）" hint={currentDraft.claudeAutoMemory === 'off'
              ? '只在群聊里的 Claude Code 会话（终端或内置 ACP）关掉 Claude 按工作目录保存的自带记忆，群 A 的内容不会再经它出现在群 B。新拉起的 Claude 进程生效；私聊、定时任务和子会话不受影响，用户在 Agent 环境变量或 Claude 设置里显式设的值优先。'
              : 'Claude Code 默认按工作目录保存自带记忆，不受上面的群记忆范围约束：同一工作目录下各群和你自己的 Claude 共用一份。选「关闭」后只在群聊里的 Claude Code 会话关掉它。'}>
              <Select aria-label="Claude 自带记忆（群聊）" value={currentDraft.claudeAutoMemory} onChange={e => updateCurrentDraft({ claudeAutoMemory: e.target.value === 'off' ? 'off' : 'inherit' })}>
                <option value="inherit">继承 Claude 自己的设置（默认）</option>
                <option value="off">在群聊里关闭</option>
              </Select>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-memory-agent">
                  整理 Agent
                </label>
                <Select
                  id="bot-memory-agent"
                  value={currentDraft.memoryAgentId}
                  onChange={e => updateCurrentDraft({ memoryAgentId: e.target.value })}
                >
                  <option value="">沿用机器人默认 Agent</option>
                  {agents.map(agent => (
                    <option key={agent.id} value={agent.id}>{agent.name}</option>
                  ))}
                </Select>
              </div>
              <Field label="整理模型" hint="留空则沿用默认模型。">
                <Input
                  value={currentDraft.memoryModel}
                  onChange={e => updateCurrentDraft({ memoryModel: e.target.value })}
                  placeholder="可选，例如 gpt-4o-mini"
                />
              </Field>
            </div>
          </>
        )}
        {activeBot && currentDraft.memoryEnabled && (
          <div className="rounded-md border border-subtle bg-muted p-3 space-y-1.5 text-caption text-secondary">
            {memoryStatusQuery.isLoading ? (
              <p className="text-subtle">读取中…</p>
            ) : memoryStatusQuery.isError ? (
              <p className="text-warning">记忆状态读取失败</p>
            ) : memoryStatusQuery.data?.groups ? (
              <>
                <p>
                  当前范围：{memoryStatusQuery.data.groupMemoryScope === 'per-group' ? '每个群各自一份，各群记忆互不可见' : '各群共用一份'}
                </p>
                <p>
                  {memoryStatusQuery.data.groupMemoryScope === 'per-group' ? '原各群共用的记忆（已停用，数据保留）' : '群共享记忆'}：{memoryStatusQuery.data.groups.liveEntries} 条 · {memoryStatusQuery.data.groups.topics} 个主题 · 待提取 {memoryStatusQuery.data.groups.pendingTurns} 轮
                </p>
                <p>
                  上次提取 {memoryStatusQuery.data.groups.lastExtractionAt ? formatMemoryTime(memoryStatusQuery.data.groups.lastExtractionAt) : '尚未提取'} · 上次整理 {memoryStatusQuery.data.groups.lastConsolidationAt ? formatMemoryTime(memoryStatusQuery.data.groups.lastConsolidationAt) : '尚未整理'}
                </p>
                {memoryStatusQuery.data.groups.running && (
                  <p>
                    正在运行：{memoryStatusQuery.data.groups.running.kind === 'extraction' ? '提取' : '整理'}
                  </p>
                )}
                <p>
                  {memoryStatusQuery.data.groups.lastRun ? (
                    <>
                      <span>{`上次运行：${memoryStatusQuery.data.groups.lastRun.kind === 'extraction' ? '提取' : '整理'} · ${formatMemoryTime(memoryStatusQuery.data.groups.lastRun.at)} · `}</span>
                      {memoryStatusQuery.data.groups.lastRun.ok ? (
                        <span>成功</span>
                      ) : (
                        <span className="text-warning">
                          失败{memoryStatusQuery.data.groups.lastRunLabel ? ` ${memoryStatusQuery.data.groups.lastRunLabel}` : ''}
                        </span>
                      )}
                    </>
                  ) : (
                    '上次运行：尚未运行'
                  )}
                </p>
                <p className="pt-1 text-meta text-subtle">
                  {memoryStatusQuery.data.groupMemoryScope === 'per-group' ? '各群和私聊的记忆各自独立，在对应的群或私聊里发 /memory 查看。' : '私聊的记忆各自独立，在对应私聊里发 /memory 查看。'}
                </p>
              </>
            ) : null}
          </div>
        )}
        <p className="text-caption text-subtle">{currentDraft.groupMemoryScope === 'per-group' ? '各群记忆互不可见，私聊各自独立' : '各群共享同一份记忆，私聊各自独立'}；仅作为参考内容注入，不授予操作权限。</p>
      </div>
      <div id={botDetailFields.teamMemoryEnabled.anchor} tabIndex={-1} className="space-y-3 border-t border-subtle pt-4">
        <h4 className="text-caption font-semibold text-primary">团队记忆</h4>
        <label className="flex items-center gap-2 text-caption">
          <input
            type="checkbox"
            checked={currentDraft.teamMemoryEnabled}
            onChange={e => updateCurrentDraft({ teamMemoryEnabled: e.target.checked })}
            className="rounded border-default text-action focus:ring-action"
          />
          <span>启用团队记忆</span>
        </label>
        <p className="text-caption text-secondary">{teamMemoryNotice}单个群或群名规则可以另外设置开或关。</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="团队记忆 Agent" hint="用来整理群聊内容。留空沿用记忆 Agent，再回落默认 Agent。">
            <Select aria-label="团队记忆 Agent" value={currentDraft.teamMemoryAgentId} onChange={e => updateCurrentDraft({ teamMemoryAgentId: e.target.value })}>
              <option value="">沿用记忆或默认 Agent</option>
              {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </Select>
          </Field>
          <Field label="团队记忆模型" hint="留空沿用记忆模型，再回落默认模型。">
            <Input aria-label="团队记忆模型" value={currentDraft.teamMemoryModel} onChange={e => updateCurrentDraft({ teamMemoryModel: e.target.value })} placeholder="沿用记忆或默认模型"/>
          </Field>
        </div>
        {organizer && !organizer.ready && (
          <Banner tone="warning">
            {organizer.reason}
            {organizerChanged && <span className="block">这是按已保存的设置检查的，保存后会重新检查。</span>}
          </Banner>
        )}
      </div>
    </>
  );
}
