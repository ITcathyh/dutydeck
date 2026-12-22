import type { Dispatch, SetStateAction } from 'react';
import { ExternalLink } from 'lucide-react';
import type { useGroupSave } from './useGroupSave';
import type { useGroupEditorQueries } from './useGroupEditorQueries';
import type { useGroupData } from './useGroupData';
import type { useGroupRoles } from './useGroupRoles';
import type { useParticipationLevel } from './useParticipationLevel';
import type { ManagedGroup } from '../../api';
import { ExecutionSection } from './sections/ExecutionSection';
import { TriggerSection } from './sections/TriggerSection';
import { PresentationSection } from './sections/PresentationSection';
import { RolesSection } from './sections/RolesSection';
import { GroupRoleProfile } from './sections/GroupRoleProfile';
import { ToolsSection } from './sections/ToolsSection';
import type { Agent, LarkBotConfig, ManagedGroupBot } from '../../api';
import { Button, SaveBar } from '../../ui/primitives';
import type { GroupBotDraft } from '../draft-store';

export function GroupBotEditor({ currentDraft, activeGroup, activeBotEntry, activeChatId, activeGroupKey, botConfig, botDisplayName, agents, onNavigateToBot, rolesOpen, setRolesOpen, advancedOpen, setAdvancedOpen, save, queries, data, roles, level }: {
  currentDraft: GroupBotDraft;
  activeGroup: ManagedGroup;
  activeBotEntry: ManagedGroupBot;
  activeChatId: string | undefined;
  activeGroupKey: string | undefined;
  botConfig: LarkBotConfig | undefined;
  botDisplayName: string;
  agents: Agent[];
  onNavigateToBot: (appId: string) => void;
  rolesOpen: boolean;
  setRolesOpen: Dispatch<SetStateAction<boolean>>;
  advancedOpen: boolean;
  setAdvancedOpen: Dispatch<SetStateAction<boolean>>;
  save: ReturnType<typeof useGroupSave>;
  queries: ReturnType<typeof useGroupEditorQueries>;
  data: ReturnType<typeof useGroupData>;
  roles: ReturnType<typeof useGroupRoles>;
  level: ReturnType<typeof useParticipationLevel>;
}) {
  const { updateDraft, resetDraft, presentationError, isDirty, submitSave, savingThisBot } = save;
  return (
    <div className="space-y-6 rounded-lg border border-action-border bg-surface p-4 sm:p-6 shadow-card">
      <div className="flex items-center justify-between border-b border-subtle pb-3">
        <div>
          <span className="text-meta font-semibold uppercase tracking-wider text-action">
            正在配置
          </span>
          <h3 className="text-title font-semibold text-primary">
            {activeGroup.name} / {botDisplayName}
          </h3>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onNavigateToBot(activeBotEntry.appId)}
        >
          <ExternalLink size={13} className="mr-1" />
          查看 Bot 默认设置
        </Button>
      </div>

      {/* 1. 执行设置：Agent、目录、模型、推理强度 */}
      <ExecutionSection currentDraft={currentDraft} updateDraft={updateDraft} botConfig={botConfig} agents={agents} data={data} queries={queries} />

      {/* 2. 消息触发与回复行为 */}
      <TriggerSection currentDraft={currentDraft} updateDraft={updateDraft} botConfig={botConfig} activeBotEntry={activeBotEntry} activeChatId={activeChatId} activeGroupKey={activeGroupKey} save={save} level={level} />

      {/*
        谁能在本群使用这个 Bot。

        独立成一节，不折进「高级」：它是权限而不是偏好，藏起来会让人以为
        「配了 oncall 或加了角色」就等于限定了访问范围——那是三件不同的事。
      */}
      <PresentationSection currentDraft={currentDraft} updateDraft={updateDraft} activeBotEntry={activeBotEntry} queries={queries} />

      {/* 3. 成员操作角色与授权 (can_talk / can_operate) */}
      <RolesSection currentDraft={currentDraft} activeBotEntry={activeBotEntry} rolesOpen={rolesOpen} setRolesOpen={setRolesOpen} queries={queries} roles={roles} />

      {/* 本群的权限档案：只能在机器人的档案上再收紧，改动立即保存 */}
      {activeChatId && <GroupRoleProfile key={`${activeBotEntry.appId}:${activeChatId}`} appId={activeBotEntry.appId} chatId={activeChatId} botProfileId={botConfig?.roleProfileId} />}

      {/* 4. 高级群工具覆盖 */}
      <ToolsSection currentDraft={currentDraft} updateDraft={updateDraft} advancedOpen={advancedOpen} setAdvancedOpen={setAdvancedOpen} queries={queries} />

      {/* 底部聚合保存条 */}
      <SaveBar
        className="border-t border-subtle pt-4"
        dirty={isDirty}
        saving={savingThisBot}
        error={presentationError}
        savedText="已保存。"
        hint="（执行设置用于新话题，权限立即生效）"
        saveLabel="保存配置"
        onReset={resetDraft}
        onSave={submitSave}
      />
    </div>
  );
}
