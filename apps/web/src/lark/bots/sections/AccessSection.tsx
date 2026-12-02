import type { Dispatch, SetStateAction } from 'react';
import { ChevronDown, ChevronRight, Shield } from 'lucide-react';
import type { useBotHook } from '../useBotHook';
import type { useBotSave } from '../useBotSave';
import type { RiskControlMode } from '../../../api';
import type { BotDraft } from '../../draft-store';
import { Banner, Button, Card, Field, Input, Select } from '../../../ui/primitives';

export function AccessSection({ currentDraft, updateCurrentDraft, activeAppId, advancedOpen, setAdvancedOpen, hook, save }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
  activeAppId: string | undefined;
  advancedOpen: boolean;
  setAdvancedOpen: Dispatch<SetStateAction<boolean>>;
  hook: ReturnType<typeof useBotHook>;
  save: ReturnType<typeof useBotSave>;
}) {
  const { hookDraft, routingAgentIds, hookQueryKey, hookStatus, missingHook, installHook, installingThisBot } = hook;
  const { savingThisBot } = save;
  return (
    <>
      <Card padding="md" className="space-y-3">
        <button
          type="button"
          onClick={() => setAdvancedOpen(v => !v)}
          className="flex w-full items-center justify-between text-left text-body font-semibold text-primary"
        >
          <span className="flex items-center gap-2">
            <Shield size={16} className="text-sidebar-accent" />
            权限与风险控制
          </span>
          {advancedOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>

        {advancedOpen && (
          <div className="space-y-4 border-t border-subtle pt-3">
            <div className="flex flex-wrap gap-4">
              <label className="flex items-center gap-2 text-caption">
                <input
                  type="checkbox"
                  checked={currentDraft.groupToolsEnabled}
                  onChange={e => updateCurrentDraft({ groupToolsEnabled: e.target.checked })}
                  className="rounded border-default text-action focus:ring-action"
                />
                <span>允许它读取群聊内容</span>
              </label>
              <label className="flex items-center gap-2 text-caption">
                <input
                  type="checkbox"
                  checked={currentDraft.groupToolsAllowSend}
                  onChange={e => updateCurrentDraft({ groupToolsAllowSend: e.target.checked })}
                  className="rounded border-default text-action focus:ring-action"
                />
                <span>允许它主动往群里发消息</span>
              </label>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1.5 block text-caption font-medium text-secondary" htmlFor="bot-risk-mode">
                  遇到高危命令时
                </label>
                <Select
                  id="bot-risk-mode"
                  value={currentDraft.riskControlMode}
                  onChange={e => updateCurrentDraft({ riskControlMode: e.target.value as RiskControlMode })}
                >
                  <option value="off">不做检查</option>
                  <option value="guidance">提醒 Agent 谨慎执行</option>
                  <option value="enforced">拒绝未授权的高危命令</option>
                </Select>
              </div>

              <Field label="哪些命令算高危" hint="正则表达式，匹配到的命令按上面的方式处理。">
                <Input
                  value={currentDraft.highRiskPattern}
                  onChange={e => updateCurrentDraft({ highRiskPattern: e.target.value })}
                  placeholder="例如 rm -rf|mkfs"
                  className="font-mono text-meta"
                />
              </Field>
            </div>
          </div>
        )}
      </Card>

      {currentDraft.riskControlMode === 'enforced' && <Card className="p-4">
        <div className="text-caption font-medium text-primary">拦截 Hook</div>
        <p className="mt-1 text-caption text-subtle">{hookStatus.isFetching ? '正在检查当前工作区和 Agent…' : missingHook ? `${missingHook.agentId}: ${missingHook.reason ?? '尚未安装拦截 Hook，请先配置再保存。'}` : hookStatus.isSuccess ? `已为 ${routingAgentIds.join('、')} 配置拦截 Hook。` : '检查拦截 Hook 失败，请重试。'}</p>
        {hookStatus.error && <Banner tone="danger">{hookStatus.error.message}</Banner>}
        {hookStatus.data?.map(status => status.trustInstructions ? <p key={status.agentId} className="mt-1 text-caption text-subtle">{status.trustInstructions}</p> : null)}
        {missingHook?.installed && missingHook.nativeReady === false ? <Button variant="secondary" className="mt-2" loading={hookStatus.isFetching} onClick={() => { void hookStatus.refetch(); }}>重新检查 Hook</Button> : <Button variant="secondary" className="mt-2" loading={installingThisBot} disabled={savingThisBot || missingHook?.supported === false || !currentDraft.workspace.trim()} onClick={() => installHook.mutate({ appId: activeAppId!, draft: currentDraft, targets: hookDraft, queryKey: hookQueryKey })}>配置拦截 Hook</Button>}
        <p className="mt-1 text-meta text-subtle">按当前草稿的工作区、默认、兜底和分流 Agent 安装，不保存其他修改。</p>
      </Card>}
    </>
  );
}
