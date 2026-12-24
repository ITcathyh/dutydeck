import { useState, useMemo, useEffect, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Bot, Plus } from 'lucide-react';
import { BotList } from './BotList';
import { MasterDetailLayout } from '../MasterDetailLayout';
import { useTextFilter } from '../useTextFilter';
import { BotHeaderCard } from './BotHeaderCard';
import { useBotData } from './useBotData';
import { useBotDraft } from './useBotDraft';
import { groupRulesProblem } from './bot-draft';
import { deriveBotView } from './bot-view';
import { useBotQueries } from './useBotQueries';
import { useBotSave } from './useBotSave';
import { useBotHook } from './useBotHook';
import { DefaultsSection } from './sections/DefaultsSection';
import { LeaderSection } from './sections/LeaderSection';
import { MemorySection } from './sections/MemorySection';
import { TeamMemorySection } from './sections/TeamMemorySection';
import { RoleSection } from './sections/RoleSection';
import { GroupRulesSection } from './sections/GroupRulesSection';
import { BotAdminsSection } from './sections/BotAdminsSection';
import { GroupsSection } from './sections/GroupsSection';
import { AccessSection } from './sections/AccessSection';
import { BoundarySection } from './sections/BoundarySection';
import { queryKeys } from '../../queries';
import { botDetailFields, focusSettingFieldWhenAvailable } from '../../settings/settings-search';
import type { LarkSetupTarget } from '../../lib/app-route';
import { api, type Agent, type LarkBotConfig } from '../../api';
import { Button, Card, ConflictBanner, EmptyState, SaveBar } from '../../ui/primitives';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { toastStore } from '../../ui/useToasts';

const botSearchFields = (bot: LarkBotConfig) => [bot.name, bot.appId, bot.workspace];

export type BotManagementProps = {
  selectedAppId?: string;
  field?: string;
  onSelectBot(appId: string): void;
  onOpenLarkSetup(target?: LarkSetupTarget): void;
  onSelectGroup(chatId: string, appId?: string): void;
  agents: Agent[];
  larkListeningDisabled?: boolean;
};

export function BotManagement({
  selectedAppId,
  field,
  onSelectBot,
  onOpenLarkSetup,
  onSelectGroup,
  agents,
  larkListeningDisabled = false
}: BotManagementProps) {
  const qc = useQueryClient();
  const root = useRef<HTMLDivElement>(null);
  const destination = field && Object.hasOwn(botDetailFields, field) ? botDetailFields[field as keyof typeof botDetailFields] : undefined;
  const [filterText, setFilterText] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [deleteConfirmAppId, setDeleteConfirmAppId] = useState<string | null>(null);
  /*
    草稿在模块级 store 里，不在这个组件里。

    这个组件是 <main> 按 primaryNav 分派的一级视图，切去任务或群聊即卸载。
    草稿放 useState 会让「改了目录 → 切走看一眼 → 切回来」静默丢字段，
    而契约要求切换对象与视图都不能丢（见 draft-store.ts 头注释）。
  */
  const data = useBotData();
  const { larkConfig, managedGroups, bots } = data;


  /*
    当前选中的 Bot。

    **没有 selectedAppId 时不自动选中首项**：窄屏的「返回机器人列表」正是靠清空
    selectedAppId 实现的，自动回退到 bots[0] 会让详情立刻又占满屏幕，用户永远
    退不回列表。桌面端两栏并存，右侧显示空态提示也比选错对象好。
  */
  const activeBot = useMemo(
    () => selectedAppId ? bots.find(b => b.appId === selectedAppId) : undefined,
    [bots, selectedAppId]
  );

  const activeAppId = activeBot?.appId;

  useEffect(() => {
    if (!activeBot || !destination || !root.current) return;
    return focusSettingFieldWhenAvailable(root.current, destination.anchor, 'parent' in destination ? botDetailFields[destination.parent].anchor : undefined);
  }, [activeBot?.appId, field]);

  const draft = useBotDraft({ activeBot, activeAppId, larkConfig });
  const { conflicts, currentDraft, updateCurrentDraft, resetCurrentDraft, discardAndReload, isDirty } = draft;
  const view = deriveBotView({ currentDraft, activeBot, agents, updateCurrentDraft });
  const { leaderError } = view;
  const queries = useBotQueries({ activeAppId, activeBot, currentDraft, leaderEnabled: view.leaderEnabled });
  const save = useBotSave({ activeBot, activeAppId, currentDraft, leaderError });
  const { idleCompactHoursValid, submitSave, savingThisBot } = save;
  const hook = useBotHook({ activeBot, activeAppId, currentDraft });

  // 删除 Bot
  const deleteMutation = useMutation({
    mutationFn: (appId: string) => api.deleteLarkConfig(appId),
    onSuccess: (nextConfig) => {
      setDeleteConfirmAppId(null);
      if (nextConfig) qc.setQueryData(queryKeys.larkConfig(), nextConfig);
      void qc.invalidateQueries({ queryKey: queryKeys.larkConfig() });
      toastStore.push({ kind: 'success', key: 'delete-bot', title: '机器人已移除' });
    }
  });

  const filteredBots = useTextFilter(bots, filterText, botSearchFields);

  // 该 Bot 参与的群聊
  const botGroups = useMemo(() => {
    if (!activeBot || !managedGroups.data?.groups) return [];
    return managedGroups.data.groups.filter(g =>
      g.bots.some(b => b.appId === activeBot.appId)
    );
  }, [activeBot, managedGroups.data]);

  return (
    <>
      <MasterDetailLayout
        rootRef={root}
        beforeHeader={destination && activeBot && <p role="status" className="px-4 py-2 text-caption text-secondary">定位：{activeBot.name} · {destination.label}{'parent' in destination ? `；若选项不可见，请先检查“${botDetailFields[destination.parent].label}”。` : ''}</p>}
        title="机器人管理"
        description="统一配置飞书 Bot 的默认执行 Agent、模型、工作目录与触发规则。"
        headerAction={
          <Button variant="primary" onClick={() => onOpenLarkSetup('new')} className="shrink-0 text-caption">
            <Plus size={14} className="mr-1.5" />
            添加飞书 Bot
          </Button>
        }
        search={{ value: filterText, onChange: setFilterText, placeholder: '搜索 Bot 名称或 App ID…' }}
        list={
          <BotList
            activeBot={activeBot}
            filterText={filterText}
            filteredBots={filteredBots}
            larkListeningDisabled={larkListeningDisabled}
            onSelectBot={onSelectBot}
            data={data}
            draft={draft}
          />
        }
        hasSelection={Boolean(activeBot)}
        contentClassName="mx-auto w-full max-w-4xl space-y-6"
        onBack={() => onSelectBot('')}
        backLabel="返回机器人列表"
        emptyState={
          <EmptyState
            icon={<Bot size={36} className="text-subtle" />}
            title="未选择机器人"
            description="请从左侧选择要配置的飞书 Bot，或点击右上角添加新 Bot。"
          />
        }
      >
        {activeBot && currentDraft && (
          <>
            {/* 冲突提示 */}
            {conflicts[activeBot.appId] && (
              <ConflictBanner
                title="别人刚改过这个机器人的配置"
                message={conflicts[activeBot.appId]}
                advice="可以放弃自己的修改、载入最新配置后重来，也可以逐项核对后再保存一次。"
                busy={larkConfig.isFetching}
                onDiscard={() => void discardAndReload()}
              />
            )}

            {/* Bot 头部名片卡 */}
            <BotHeaderCard
              currentDraft={currentDraft}
              updateCurrentDraft={updateCurrentDraft}
              activeBot={activeBot}
              larkListeningDisabled={larkListeningDisabled}
              onOpenLarkSetup={onOpenLarkSetup}
              setDeleteConfirmAppId={setDeleteConfirmAppId}
            />

            {/* 区块 1：默认行为配置 */}
            <Card padding="lg" className="space-y-4">
              <div>
                <h3 className="text-body font-semibold text-primary">默认设置</h3>
                <p className="mt-0.5 text-caption text-subtle">
                  没有单独配置的群，以及私聊，都用这里的执行设置。执行设置用于新对话，群参与模式保存后生效。
                </p>
              </div>

              <DefaultsSection currentDraft={currentDraft} updateCurrentDraft={updateCurrentDraft} agents={agents} activeBot={activeBot} data={data} view={view} queries={queries} save={save} />
              <LeaderSection currentDraft={currentDraft} updateCurrentDraft={updateCurrentDraft} agents={agents} activeBot={activeBot} activeAppId={activeAppId} view={view} queries={queries} />
              <MemorySection currentDraft={currentDraft} updateCurrentDraft={updateCurrentDraft} agents={agents} activeBot={activeBot} activeAppId={activeAppId} queries={queries} />
            </Card>

            {/* 区块：团队记忆（独立操作，不进草稿） */}
            <TeamMemorySection key={`team-memory-${activeBot.appId}`} activeBot={activeBot} />

            {/* 区块：角色 */}
            <RoleSection currentDraft={currentDraft} updateCurrentDraft={updateCurrentDraft} />

            {/* 区块：外部群与群名规则 */}
            <GroupRulesSection key={activeBot.appId} activeBot={activeBot} currentDraft={currentDraft} updateCurrentDraft={updateCurrentDraft} />

            {/* 区块：机器人管理员（独立保存，不进草稿） */}
            <BotAdminsSection key={`admins-${activeBot.appId}`} activeBot={activeBot} botGroups={botGroups} />

            {/* 区块 2：参与的群聊 */}
            <GroupsSection activeBot={activeBot} botGroups={botGroups} onSelectGroup={onSelectGroup} />

            {/* 区块 3：接入与权限（折叠展开） */}
            <AccessSection
              currentDraft={currentDraft}
              updateCurrentDraft={updateCurrentDraft}
              activeAppId={activeAppId}
              advancedOpen={advancedOpen}
              setAdvancedOpen={setAdvancedOpen}
              hook={hook}
              save={save}
            />

            {/* 区块 4：职责边界与确认人 */}
            <BoundarySection currentDraft={currentDraft} updateCurrentDraft={updateCurrentDraft} activeBot={activeBot} routingAgentIds={hook.routingAgentIds} />

            {/* 底部保存条 */}
            <SaveBar
              className="sticky bottom-0 rounded-lg border border-default bg-surface p-4 shadow-card"
              dirty={isDirty}
              saving={savingThisBot}
              error={groupRulesProblem(currentDraft.groupRules)}
              saveDisabled={!idleCompactHoursValid || Boolean(leaderError)}
              savedText="已保存。"
              hint="（执行设置用于新话题，权限立即生效）"
              saveLabel="保存配置"
              onReset={resetCurrentDraft}
              onSave={submitSave}
            />
          </>
        )}
      </MasterDetailLayout>

      {/* 删除确认对话框 */}
      <ConfirmDialog
        open={Boolean(deleteConfirmAppId)}
        tone="danger"
        title="移除此飞书 Bot？"
        description="移除后将停止该 Bot 的全部监听，并清除其在 Dutydeck 中的本地配置绑定。"
        confirmLabel="确认移除"
        busy={deleteMutation.isPending}
        onCancel={() => setDeleteConfirmAppId(null)}
        onConfirm={() => {
          if (deleteConfirmAppId) deleteMutation.mutate(deleteConfirmAppId);
        }}
      />
    </>
  );
}
