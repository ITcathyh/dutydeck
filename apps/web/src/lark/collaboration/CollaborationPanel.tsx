import { QueryErrorBanner } from '../../ui/QueryErrorBanner';
import { formatLocalDateTime } from '../../lib/format-time';
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, RotateCw } from 'lucide-react';
import { useCollaborationSettings } from './useCollaborationSettings';
import { useFollowups } from './useFollowups';
import { useMandates } from './useMandates';
import { useDecisions } from './useDecisions';
import { SettingsTab } from './SettingsTab';
import { FollowupsTab } from './FollowupsTab';
import { MandatesTab } from './MandatesTab';
import { ActionsTab } from './ActionsTab';
import { DecisionsTab } from './DecisionsTab';
import { isExternalCollaborationAction, type ActiveTab } from './collaboration-utils';
import { collaborationQuery, queryKeys } from '../../queries';
import { collaborationApi, ApiError } from '../../api';
import { Badge, Banner, Button, Spinner, Tabs } from '../../ui/primitives';
import { errorMessage } from '../../lib/errors';

export { isExternalCollaborationAction, normalizeLocalDateTime } from './collaboration-utils';

export type CollaborationPanelProps = {
  appId: string;
  chatId: string;
  groupName?: string;
  botName?: string;
};

/**
 * 内部实现组件，由外层 CollaborationPanel 按 `${appId}:${chatId}` 的 key 强制重建，
 * 保证切换群 / 切换 Bot 时 query、草稿、对话框、回放结果全部隔离。
 */
function CollaborationPanelInner({ appId, chatId, groupName, botName }: CollaborationPanelProps) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.collaboration(appId, chatId);

  const overviewQuery = useQuery(collaborationQuery(appId, chatId));

  const [activeTab, setActiveTab] = useState<ActiveTab>('settings');

  // ---- Bootstrap 重新补读上下文 ----
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const bootstrapMutation = useMutation({
    mutationFn: () => collaborationApi.bootstrap(appId, chatId),
    onSuccess: async () => {
      setBootstrapError(null);
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: error => setBootstrapError(errorMessage(error, '初始化失败'))
  });

  const settings = useCollaborationSettings({ appId, chatId, overviewQuery });
  const followupsCtl = useFollowups({ appId, chatId });
  const mandatesCtl = useMandates({ appId, chatId });
  const decisionsCtl = useDecisions({ appId, chatId });

  if (overviewQuery.isLoading) {
    return (
      <div
        className="grid h-64 place-items-center rounded-lg border border-subtle bg-surface p-6"
      >
        <Spinner label="正在读取通用协作数据…" />
      </div>
    );
  }

  if (overviewQuery.isError) {
    const error = overviewQuery.error;
    const forbidden = error instanceof ApiError && error.status === 403;
    return (
      <div className="space-y-3 rounded-lg border border-subtle bg-surface p-6">
        <QueryErrorBanner query={overviewQuery}>
          {forbidden
            ? '权限不足：当前身份没有查看或管理该群通用协作配置的权限。'
            : `加载群协作信息失败：${errorMessage(error, '未知错误')}`}
        </QueryErrorBanner>
      </div>
    );
  }

  const overview = overviewQuery.data!;
  const snapshot = overview.snapshot;
  const bootstrap = snapshot.bootstrap;
  const followups = overview.followups ?? [];
  const mandates = overview.mandates ?? [];
  const actions = overview.actions ?? [];
  const decisions = overview.decisions ?? [];
  const feedbackList = overview.feedback ?? [];
  const openFollowupCount = followups.filter(f => f.status === 'open').length;
  const activeMandateCount = mandates.filter(m => m.status === 'active').length;

  // 外部动作过滤：排除内部 command 与 agent 内部状态动作
  const externalActions = actions.filter(a => isExternalCollaborationAction(a.kind));
  const unknownActions = externalActions.filter(a => a.status === 'unknown');

  const formatTime = (value?: string) => (value ? formatLocalDateTime(value) : '—');

  return (
    <div
      className="space-y-4 rounded-lg border border-subtle bg-surface p-4 shadow-sm sm:p-6"
    >
      {/* 头部 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-subtle pb-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-title font-semibold text-primary">群通用协作管理</h3>
            <Badge tone="accent">上下文 v{snapshot.contextRevision}</Badge>
            {bootstrap && (
              <Badge
                tone={
                  bootstrap.status === 'complete'
                    ? 'success'
                    : bootstrap.status === 'failed'
                    ? 'danger'
                    : 'warning'
                }
              >
                历史补读：{bootstrap.status}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-caption text-secondary">
            机器人 <span className="font-semibold text-primary">{botName || appId}</span> 在群聊{' '}
            <span className="font-semibold text-primary">{groupName || chatId}</span>{' '}
            的参与模式、长期指令、待办与委托。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            loading={bootstrapMutation.isPending}
            onClick={() => bootstrapMutation.mutate()}
          >
            <RotateCw size={14} className="mr-1.5" />
            重新补读历史
          </Button>
          <Button
            variant="ghost"
            size="sm"
            loading={overviewQuery.isFetching}
            onClick={() => void overviewQuery.refetch()}
            aria-label="刷新协作数据"
          >
            <RefreshCw size={14} />
          </Button>
        </div>
      </div>

      {bootstrapMutation.isSuccess && (
        <Banner tone="success" onDismiss={() => bootstrapMutation.reset()}>
          群聊历史上下文补读已触发。
        </Banner>
      )}
      {bootstrapError && <Banner tone="danger">{bootstrapError}</Banner>}

      {bootstrap && bootstrap.missing.length > 0 && (
        <Banner tone="warning">
          历史上下文存在缺失：<span className="font-mono text-meta">{bootstrap.missing.join(', ')}</span>
          。可点「重新补读历史」尝试补齐；补读只保存上下文，不会触发执行。
        </Banner>
      )}

      {unknownActions.length > 0 && (
        <Banner tone="warning">
          有 {unknownActions.length} 个外部投递结果待人工核对（unknown）。系统不会自动按未知结果重发，请在「动作核对」里核实。
        </Banner>
      )}

      <Tabs<ActiveTab>
        label="群协作管理导航"
        value={activeTab}
        onChange={setActiveTab}
        items={[
          { id: 'settings', label: '协作设置' },
          { id: 'followups', label: `待办事项 (${openFollowupCount}/${followups.length})` },
          { id: 'mandates', label: `委托任务 (${activeMandateCount}/${mandates.length})` },
          {
            id: 'actions',
            label: `动作核对${unknownActions.length > 0 ? ` (${unknownActions.length})` : ''}`
          },
          { id: 'decisions', label: `决策看板 (${decisions.length})` }
        ]}
      />

      {activeTab === 'settings' && (
        <SettingsTab ctl={settings} overviewQuery={overviewQuery} appId={appId} chatId={chatId} botName={botName} />
      )}

      {activeTab === 'followups' && (
        <FollowupsTab ctl={followupsCtl} followups={followups} overviewQuery={overviewQuery} formatTime={formatTime} />
      )}

      {activeTab === 'mandates' && (
        <MandatesTab ctl={mandatesCtl} mandates={mandates} followups={followups} overviewQuery={overviewQuery} formatTime={formatTime} />
      )}

      {activeTab === 'actions' && (
        <ActionsTab externalActions={externalActions} formatTime={formatTime} />
      )}

      {activeTab === 'decisions' && (
        <DecisionsTab ctl={decisionsCtl} decisions={decisions} feedbackList={feedbackList} formatTime={formatTime} />
      )}
    </div>
  );
}

/**
 * 按 scope 隔离的顶层组件：切换群或 Bot 时用 key 重建内部 panel，
 * query 缓存、表单草稿、对话框状态互不串联。
 */
export function CollaborationPanel(props: CollaborationPanelProps) {
  return <CollaborationPanelInner key={`${props.appId}:${props.chatId}`} {...props} />;
}
