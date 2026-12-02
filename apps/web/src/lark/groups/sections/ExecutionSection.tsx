import type { useGroupData } from '../useGroupData';
import type { useGroupEditorQueries } from '../useGroupEditorQueries';
import { ModeRadios } from '../ModeRadios';
import type { Agent, LarkBotConfig } from '../../../api';
import { AgentSelect, CompactSelect } from '../../../ui/CompactSelect';
import { DirectoryPicker } from '../../../ui/DirectoryPicker';
import type { GroupBotDraft } from '../../draft-store';

export function ExecutionSection({ currentDraft, updateDraft, botConfig, agents, data, queries }: {
  currentDraft: GroupBotDraft;
  updateDraft: (patch: Partial<GroupBotDraft>) => void;
  botConfig: LarkBotConfig | undefined;
  agents: Agent[];
  data: ReturnType<typeof useGroupData>;
  queries: ReturnType<typeof useGroupEditorQueries>;
}) {
  const { systemCapabilities } = data;
  const { agentOptions } = queries;
  return (
    <div className="space-y-4">
      <h4 className="text-body font-semibold text-primary">执行设置</h4>

      {/* Agent 覆盖 */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-caption font-medium text-secondary">
            执行 Agent
          </label>
          <ModeRadios
            name="agentMode"
            value={currentDraft.agentMode}
            options={[
              ['inherit', `继承 Bot 默认 (${botConfig?.defaultAgentId || '未配置'})`],
              ['set', '本群单独设置']
            ]}
            onChange={mode => updateDraft(mode === 'set' ? { agentMode: mode, agentValue: agents[0]?.id ?? '' } : { agentMode: mode })}
          />
        </div>
        {currentDraft.agentMode === 'set' && (
          <div className="pt-1">
            <AgentSelect
              agents={agents}
              value={currentDraft.agentValue}
              onChange={val => updateDraft({ agentValue: val })}
            />
          </div>
        )}
      </div>

      {/* 工作目录覆盖 */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-caption font-medium text-secondary">
            工作目录
          </label>
          <ModeRadios
            name="workspaceMode"
            value={currentDraft.workspaceMode}
            options={[
              ['inherit', `继承 Bot 默认 (${botConfig?.workspace || '默认'})`],
              ['set', '本群单独设置']
            ]}
            onChange={mode => updateDraft({ workspaceMode: mode })}
          />
        </div>
        {currentDraft.workspaceMode === 'set' && (
          <DirectoryPicker
            value={currentDraft.workspaceValue}
            onChange={val => updateDraft({ workspaceValue: val })}
            placeholder="例如 /data/projects/oncall"
            allowNative={Boolean(systemCapabilities.data?.directoryPicker)}
          />
        )}
      </div>

      {/* 模型覆盖（支持 inherit / clear / set 三态） */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-caption font-medium text-secondary">
            模型
          </label>
          <ModeRadios
            name="modelMode"
            value={currentDraft.modelMode}
            options={[
              ['inherit', '继承 Bot 默认'],
              ['clear', '使用 Agent 默认'],
              ['set', '本群单独指定']
            ]}
            onChange={mode => updateDraft({ modelMode: mode })}
          />
        </div>
        {currentDraft.modelMode === 'set' && (
          <CompactSelect
            options={[
              { value: '', label: '选择模型…' },
              ...(agentOptions.data?.models ?? []).map(m => ({ value: m.id, label: m.name }))
            ]}
            value={currentDraft.modelValue}
            placeholder="选择本群模型"
            disabledText=""
            onChange={val => updateDraft({ modelValue: val })}
          />
        )}
      </div>
    </div>
  );
}
