import type { Dispatch, SetStateAction } from 'react';
import { ChevronDown, ChevronRight, Shield } from 'lucide-react';
import type { useGroupEditorQueries } from '../useGroupEditorQueries';
import { GROUP_TOOL_SELECTS, PRESENTATION_NUMBER_OVERRIDES, PRESENTATION_TOGGLES } from '../group-draft';
import { Input, Select } from '../../../ui/primitives';
import type { GroupBotDraft, PresentationToggle } from '../../draft-store';

export function ToolsSection({ currentDraft, updateDraft, advancedOpen, setAdvancedOpen, queries }: {
  currentDraft: GroupBotDraft;
  updateDraft: (patch: Partial<GroupBotDraft>) => void;
  advancedOpen: boolean;
  setAdvancedOpen: Dispatch<SetStateAction<boolean>>;
  queries: ReturnType<typeof useGroupEditorQueries>;
}) {
  const { agentOptions } = queries;
  return (
    <div className="space-y-3 border-t border-subtle pt-4">
      <button
        type="button"
        onClick={() => setAdvancedOpen(v => !v)}
        className="flex w-full items-center justify-between text-left text-body font-semibold text-primary"
      >
        <span className="flex items-center gap-2">
          <Shield size={16} className="text-sidebar-accent" />
          群工具与值班设置（高级）
        </span>
        {advancedOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </button>

      {advancedOpen && (
        <div className="space-y-4 pt-2">
          <label className="block space-y-1 text-caption text-secondary">
            <span>推理强度</span>
            <Select value={currentDraft.reasoningMode === 'set' ? currentDraft.reasoningValue : currentDraft.reasoningMode}
              onChange={e => updateDraft(e.target.value === 'inherit' || e.target.value === 'clear' ? { reasoningMode: e.target.value, reasoningValue: '' } : { reasoningMode: 'set', reasoningValue: e.target.value })}>
              <option value="inherit">继承 Bot 默认</option>
              <option value="clear">使用 Agent 默认</option>
              {(agentOptions.data?.reasoningEfforts ?? []).map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
            </Select>
          </label>
          <label className="flex flex-wrap items-center gap-2 text-caption">
            <input
              type="checkbox"
              checked={currentDraft.oncall}
              onChange={e => updateDraft({ oncall: e.target.checked })}
              className="rounded border-default text-action focus:ring-action"
            />
            <span className="font-medium text-primary">启用本群 Oncall 模式</span>
          </label>

          <div className="grid gap-3 sm:grid-cols-3 text-caption">
            {GROUP_TOOL_SELECTS.map(({ key, label }) => (
              <div key={key}>
                <label className="mb-1 block font-medium text-secondary">{label}</label>
                <Select
                  value={currentDraft[key]}
                  onChange={e => updateDraft({ [key]: e.target.value as any })}
                >
                  <option value="inherit">继承 Bot 默认</option>
                  <option value="allow">群级允许</option>
                  <option value="deny">群级禁止</option>
                </Select>
              </div>
            ))}
          </div>

          {/* 本群里机器人说多少话。每一项都可以只在这个群改，不影响同一个 Bot 的其他群。 */}
          <div className="space-y-3 border-t border-subtle pt-4 text-caption">
            <div className="font-medium text-primary">本群消息呈现</div>
            <div className="grid gap-3 sm:grid-cols-2">
              {PRESENTATION_TOGGLES.map(({ key, label, hint }) => (
                <div key={key}>
                  <label className="mb-1 block font-medium text-secondary">{label}</label>
                  <Select
                    aria-label={label}
                    value={currentDraft[key]}
                    onChange={e => updateDraft({ [key]: e.target.value as PresentationToggle })}
                  >
                    <option value="inherit">继承 Bot 默认</option>
                    <option value="on">本群开启</option>
                    <option value="off">本群关闭</option>
                  </Select>
                  <div className="mt-1 text-meta text-subtle">{hint}</div>
                </div>
              ))}
              {PRESENTATION_NUMBER_OVERRIDES.map(({ modeKey, valueKey, label, valueLabel, min, max, step, hint }) => (
                <div key={modeKey}>
                  <label className="mb-1 block font-medium text-secondary">{label}</label>
                  <Select
                    aria-label={label}
                    value={currentDraft[modeKey]}
                    onChange={e => updateDraft({ [modeKey]: e.target.value as 'inherit' | 'set' })}
                  >
                    <option value="inherit">继承 Bot 默认</option>
                    <option value="set">本群单独设置</option>
                  </Select>
                  {currentDraft[modeKey] === 'set' && (
                    <Input
                      aria-label={valueLabel}
                      className="mt-1 font-mono"
                      type="number"
                      min={min}
                      max={max}
                      step={step}
                      value={currentDraft[valueKey]}
                      onChange={e => updateDraft({ [valueKey]: e.target.value })}
                    />
                  )}
                  <div className="mt-1 text-meta text-subtle">{hint}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
