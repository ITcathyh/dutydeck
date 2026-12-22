import { useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { participationLabels, type OverviewQuery } from './collaboration-utils';
import type { useCollaborationSettings } from './useCollaborationSettings';
import { queryKeys } from '../../queries';
import { Banner, Field, Input, SaveBar, Textarea } from '../../ui/primitives';
import { GroupDutySettings } from '../groups/GroupDutySettings';

export function SettingsTab({ ctl, overviewQuery, appId, chatId, botName }: {
  ctl: ReturnType<typeof useCollaborationSettings>;
  overviewQuery: OverviewQuery;
  appId: string;
  chatId: string;
  botName: string | undefined;
}) {
  const { setSettingsDraft, settingsConflict, setSettingsConflict, settingsError, setSettingsError, settingsSuccess, setSettingsSuccess, currentSettings, draft, isSettingsDirty, saveSettingsMutation } = ctl;
  const queryClient = useQueryClient();
  const queryKey = queryKeys.collaboration(appId, chatId);
  const ruleStatus = overviewQuery.data?.groupStatus?.rule;
  const ruleName = ruleStatus?.fields.some(item => item.field === 'participation' && item.inRule && item.choice !== 'own') ? ruleStatus.rule?.name : undefined;
  return (
    <div className="space-y-4 pt-1">
      {settingsConflict && (
        <Banner
          tone="danger"
          action={{
            label: '放弃草稿并载入最新',
            onClick: () => {
              setSettingsConflict(false);
              setSettingsDraft(null);
              void overviewQuery.refetch();
            }
          }}
        >
          设置已被他人修改（版本冲突）。你编辑的内容仍保留在表单里，没有提交；请核对后再保存，或放弃草稿载入最新版本。
        </Banner>
      )}
      {settingsError && !settingsConflict && <Banner tone="danger">{settingsError}</Banner>}
      {settingsSuccess && (
        <Banner tone="success" onDismiss={() => setSettingsSuccess(false)}>
          协作设置已保存。
        </Banner>
      )}

      {draft && (
        <>
          <div className="space-y-2">
            <div className="text-body font-semibold text-primary">参与模式</div>
            {currentSettings && <p className="text-caption text-subtle">当前生效：{participationLabels[currentSettings.participation].title}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              {(['inherit', 'off', 'observe', 'selective', 'eager'] as const).map(mode => {
                const selected = mode === 'inherit' ? draft.inheritParticipation : !draft.inheritParticipation && draft.participation === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setSettingsDraft(mode === 'inherit'
                        ? { ...draft, inheritParticipation: true }
                        : { ...draft, participation: mode, inheritParticipation: false });
                      setSettingsSuccess(false);
                    }}
                    className={`rounded-lg border p-3 text-left transition-colors ${
                          selected
                            ? 'border-action bg-action-soft shadow-sm'
                            : 'border-subtle hover:bg-hover'
                        }`}
                  >
                    <div className="flex items-center justify-between">
                      <strong className="text-body font-medium text-primary">
                        {mode === 'inherit' ? ruleName ? `跟随群名规则「${ruleName}」` : '跟随机器人默认' : participationLabels[mode].title}
                      </strong>
                      {selected && <Check size={16} className="text-action" />}
                    </div>
                    <p className="mt-1 text-caption text-subtle">{mode === 'inherit' ? ruleName ? '规则改动后，本群同步生效' : '机器人默认参与模式变化时，本群同步生效' : participationLabels[mode].desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          <Field label="长期指令" hint="进入该群的判定与任务提示词，最多 8000 字。">
            <Textarea
              rows={4}
              maxLength={8000}
              value={draft.instructions}
              onChange={e => {
                setSettingsDraft({ ...draft, instructions: e.target.value });
                setSettingsSuccess(false);
              }}
              placeholder="例如：优先中文沟通；评审方案时先核对测试与回滚；未经要求不主动触发发布。"
            />
          </Field>

          <div className="grid gap-4 rounded-lg border border-subtle bg-muted p-4 sm:grid-cols-2">
            <Field label="每小时主动投递上限（0–60）">
              <Input
                type="number"
                min={0}
                max={60}
                className="w-32"
                value={draft.maxProactivePerHour}
                onChange={e => {
                  const value = Math.min(60, Math.max(0, Number(e.target.value) || 0));
                  setSettingsDraft({ ...draft, maxProactivePerHour: value });
                  setSettingsSuccess(false);
                }}
              />
            </Field>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 rounded border-default text-action focus:ring-action"
                checked={draft.notificationsPaused}
                onChange={e => {
                  setSettingsDraft({ ...draft, notificationsPaused: e.target.checked });
                  setSettingsSuccess(false);
                }}
              />
              <span>
                <span className="block text-caption font-semibold text-primary">
                  全群主动投递暂停
                </span>
                <span className="mt-1 block text-meta text-subtle">
                  暂停所有定时委托与主动通知，但显式 @ 仍正常响应。
                </span>
              </span>
            </label>
          </div>

          <SaveBar
            className="border-t border-subtle pt-3"
            dirty={isSettingsDirty}
            saving={saveSettingsMutation.isPending}
            savedText={`当前为已保存版本（rev ${draft.revision}）。`}
            saveLabel="保存设置"
            onReset={() => {
              setSettingsDraft(null);
              setSettingsConflict(false);
              setSettingsError(null);
            }}
            onSave={() => saveSettingsMutation.mutate(draft)}
          />
        </>
      )}
      {overviewQuery.data?.duty && (
        <GroupDutySettings
          appId={appId}
          chatId={chatId}
          botName={botName}
          duty={overviewQuery.data.duty}
          scenarios={overviewQuery.data.scenarios ?? []}
          onSaved={() => queryClient.invalidateQueries({ queryKey })}
        />
      )}
    </div>
  );
}
