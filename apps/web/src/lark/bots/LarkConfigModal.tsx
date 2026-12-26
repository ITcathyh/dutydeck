import { Bot, Check, ExternalLink, Plus, Trash2, Wrench, X } from 'lucide-react';
import { useLarkBotWizard } from './useLarkBotWizard';
import { BotCredentialsStep } from './BotCredentialsStep';
import { BotAgentStep } from './BotAgentStep';
import { LarkAppSetupSummary } from './LarkAppSetupSummary';
import { initialBotStep } from './wizard-draft';
import { botSettingFields } from '../../settings/settings-search';
import type { SettingsLeaveGuard } from '../../settings/ControlCenterModal';
import type { LarkSetupTarget } from '../../lib/app-route';
import type { Agent } from '../../api';
import { Badge, Banner, Button, Dialog, IconButton, Skeleton } from '../../ui/primitives';
import { ConfirmDialog } from '../../ui/ConfirmDialog';

export type LarkConfigModalProps = { agents: Agent[]; target?: LarkSetupTarget; field?: string; onLeaveGuardChange?(guard: SettingsLeaveGuard | undefined): void; onClose(): void };

export function LarkConfigModal({ agents, target, field, onLeaveGuardChange, onClose }: LarkConfigModalProps) {
  const ctl = useLarkBotWizard({ agents, target, field, onLeaveGuardChange, onClose });
  const { requestClose, current, dismissible, form, canSave, save, step, draftValues, draftSignature, config, creationBusy, configurationBusy, requestLeave, discardApproved, setSelectedAppId, setStep, selectedAppId, addBot, destination, missingTarget, latestSetup, setupFromCreation, hookStatus, enforcedHookReady, routingAgentIds, highRiskPatternValidation, installHook, draftRevision, hookQueryKey, formError, permissionRelatedError, permissionSettingsUrl, revisionConflict, reload, remove, setConfirmation, agentCapabilitiesPending, pendingLeave, setPendingLeave, setBaseline, confirmation } = ctl;
  const { appId, restrictUsers, riskControlMode, defaultAgentId, workspace, highRiskPattern, fallbackAgentId, defaultAgentWeights } = draftValues;
  return <>
  <Dialog open onClose={requestClose} label={current ? `更新飞书 Bot：${current.name}` : '绑定飞书 Bot'} size="md" closeOnEscape={dismissible} closeOnScrim={dismissible}>
    {/* <form> 插在 Dialog 与 Header/Body/Footer 之间会打断 flex 链，所以自己接上。 */}
    <form ref={form} onSubmit={event => { event.preventDefault(); if (canSave) save.mutate({ step, values: draftValues, signature: draftSignature, appId: appId.trim(), restrictUsers }); }} className="flex min-h-0 flex-1 flex-col">
      <Dialog.Header className="flex-wrap"><div className="min-w-0 flex-1"><h2 className="text-body font-semibold text-primary">{current ? `更新飞书 Bot：${current.name}` : '绑定飞书 Bot'}</h2><p className="mt-0.5 text-caption text-subtle">Bot 负责收发消息，Agent 负责执行任务</p></div><div className="order-3 mt-2 flex w-full shrink-0 items-center justify-end gap-0.5 sm:order-none sm:ml-auto sm:mt-0 sm:w-auto"><a href="https://open.larkoffice.com/app" target="_blank" rel="noreferrer" className="flex min-h-10 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-caption font-medium text-subtle transition-colors duration-fast ease-out hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring">飞书开发者后台<ExternalLink size={12}/></a><a href="https://open.larkoffice.com/page/launcher?from=backend_oneclick" target="_blank" rel="noreferrer" className="flex min-h-10 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-caption font-medium text-secondary transition-colors duration-fast ease-out hover:bg-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring">快速创建应用<ExternalLink size={12}/></a></div><IconButton label="关闭" onClick={requestClose}><X size={15}/></IconButton></Dialog.Header>
      <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-subtle bg-muted px-3 py-2">
        {config.data?.bots.map(bot => <button key={bot.appId} type="button" disabled={creationBusy || configurationBusy} onClick={() => requestLeave(() => { discardApproved.current = false; setSelectedAppId(bot.appId); setStep(initialBotStep(bot)); })} className={`flex h-10 max-w-[250px] shrink-0 items-center gap-1.5 rounded-md px-2.5 text-caption font-medium transition-colors duration-fast ease-out ${selectedAppId === bot.appId ? 'border border-default bg-surface text-primary shadow-card' : 'border border-transparent text-subtle hover:bg-hover hover:text-primary'}`}><Bot size={13} className="shrink-0"/><span title={bot.name} className="min-w-0 max-w-32 truncate">{bot.tabLabel}</span>{bot.setupComplete ? <span title="配置完成" className="shrink-0"><Badge tone="success"><Check size={9}/>已配置</Badge></span> : <span className="shrink-0"><Badge tone="warning">{bot.credentialUnavailable ? '凭据不可用' : '待配置'}</Badge></span>}{bot.activeListening && !config.data?.listeningDisabled && bot.listening && <span title="监听已启动" className="h-1.5 w-1.5 shrink-0 rounded-full bg-success-solid"/>}</button>)}
        <button type="button" disabled={creationBusy || configurationBusy} aria-pressed={selectedAppId === ''} onClick={() => selectedAppId === '' ? addBot() : requestLeave(addBot)} className={`flex h-10 shrink-0 items-center gap-1 rounded-md px-2.5 text-caption font-medium transition-colors duration-fast ease-out ${selectedAppId === '' ? 'border border-default bg-surface text-primary shadow-card' : 'border border-transparent text-subtle hover:bg-hover hover:text-primary'}`}><Plus size={13}/>新增机器人</button>
      </div>
      <Dialog.Body className="space-y-3.5">
        {destination && current && <p role="status" className="text-caption text-secondary">定位：{current.name} · {destination.label}{'parent' in destination ? `；若当前选项不可见，请先检查“${botSettingFields[destination.parent].label}”及 Agent 支持情况。` : ''}</p>}
        {config.isLoading ? <Skeleton variant="row" lines={3}/> : missingTarget ? <Banner tone="warning">找不到指定机器人。请选择已有机器人或点击新增机器人。</Banner> : <>
          <div className="mb-1 grid grid-cols-2 rounded-md bg-muted p-1"><button type="button" disabled={configurationBusy} onClick={() => setStep(1)} className={`min-h-10 rounded-md px-3 text-caption font-medium transition-colors duration-fast ease-out ${step === 1 ? 'bg-surface text-primary shadow-card' : 'text-subtle'}`}><span className="mr-1.5 inline-grid h-5 w-5 place-items-center rounded-full bg-inverse text-meta text-on-inverse">1</span>连接飞书应用</button><button type="button" disabled={!current || current.credentialUnavailable || configurationBusy} onClick={() => setStep(2)} className={`min-h-10 rounded-md px-3 text-caption font-medium transition-colors duration-fast ease-out disabled:opacity-40 ${step === 2 ? 'bg-surface text-primary shadow-card' : 'text-subtle'}`}><span className="mr-1.5 inline-grid h-5 w-5 place-items-center rounded-full bg-inverse text-meta text-on-inverse">2</span>选择 Agent 并启用</button></div>
          <p role={selectedAppId === '' ? 'status' : undefined} className="-mt-1 text-caption text-subtle">{step === 1 ? current ? '填写飞书应用凭据并配置必要能力；成员范围可以留空，稍后再收紧。' : '正在新增机器人。可以创建新应用，或填写已有应用的 App ID 和 App Secret，再点击“下一步”。' : '选择处理飞书消息的 Agent、确认工作方式并启用监听。'}</p>
          {agents.length === 0 && <Banner tone="warning" role="alert">当前没有可用 Agent。你可以先保存飞书应用，但完成绑定前需要安装并登录 Agent CLI，然后重启 Dutydeck。</Banner>}
          {latestSetup?.publication === 'pending_review' && <Banner tone="warning">应用已提交发布，正在等待飞书管理员审核。可以先保存 Agent 设置，审核通过后生效。{current && <a href={`https://open.larkoffice.com/app/${encodeURIComponent(current.appId)}`} target="_blank" rel="noreferrer" className="ml-1 underline">查看审核进度</a>}</Banner>}
          {latestSetup && <LarkAppSetupSummary setup={latestSetup} fromCreation={setupFromCreation}/>}
          {step === 1 ? <BotCredentialsStep ctl={ctl}/> : <BotAgentStep ctl={ctl} agents={agents}/>}
        </>}
        {current && riskControlMode === 'enforced' && <div className="mt-3 space-y-2 border-t border-default pt-3"><div className="text-caption font-medium text-primary">拦截 Hook</div><div className="mt-0.5 text-caption text-subtle">{hookStatus.isLoading || hookStatus.isFetching ? '正在检查当前 Agent…' : enforcedHookReady ? `已为 ${routingAgentIds.join("、")} 配置，可启用强制拦截` : hookStatus.data?.reason ?? `当前 Agent ${defaultAgentId} 尚未配置可写 Hook`}</div>{hookStatus.data?.installed && hookStatus.data.nativeReady === false ? <Button variant="secondary" fullWidth disabled={configurationBusy} onClick={() => { void hookStatus.refetch(); }}>重新检查 Hook</Button> : hookStatus.isSuccess && !enforcedHookReady && <Button variant="secondary" fullWidth icon={<Wrench size={12}/>} disabled={!current || configurationBusy || !workspace.trim() || !highRiskPatternValidation.valid || hookStatus.data?.supported === false} onClick={() => installHook.mutate({ appId: current!.appId, revision: draftRevision.current, pattern: highRiskPattern, draft: { workspace, defaultAgentId, fallbackAgentId, defaultAgentWeights }, queryKey: hookQueryKey })}>{installHook.isPending ? '正在配置拦截 Hook' : '配置拦截 Hook'}</Button>}{hookStatus.data?.supported === false && <Banner tone="warning">{hookStatus.data.reason}</Banner>}{hookStatus.data?.trustInstructions && <Banner tone="info">{hookStatus.data.trustInstructions}</Banner>}</div>}
        {formError && <Banner tone="danger">{formError.message}{permissionRelatedError && permissionSettingsUrl && <a href={permissionSettingsUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex min-h-10 items-center gap-1 font-medium text-danger underline decoration-danger-border underline-offset-2 hover:text-danger-solid">打开当前机器人的权限配置<ExternalLink size={11}/></a>}</Banner>}
        {revisionConflict && <Banner tone="warning">你的草稿仍保留。加载最新配置会替换当前填写内容。<Button variant="secondary" disabled={configurationBusy} onClick={() => reload.mutate()}>加载最新配置并放弃草稿</Button></Banner>}
      </Dialog.Body>
      {/*
        「删除配置」用 ghost + 危险文字色，不用 variant="danger" 的实心底：它待在
        次要位置，实心红会把视觉重量压过右侧真正的主操作（下一步 / 完成配置）。
      */}
      <Dialog.Footer className="justify-start">{current ? <Button variant="ghost" icon={<Trash2 size={13}/>} className="text-danger hover:bg-danger-soft hover:text-danger" onClick={() => { remove.reset(); setConfirmation('delete'); }}>删除配置</Button> : <span className="text-caption text-subtle">App ID 将作为唯一主键，不能重复配置</span>}{step === 2 && <span className="ml-auto"><Button variant="ghost" disabled={configurationBusy} onClick={() => setStep(1)}>上一步</Button></span>}<span className={step === 2 ? '' : 'ml-auto'}><Button variant="ghost" onClick={requestClose}>{creationBusy ? '稍后查看' : step === 2 && current && !current.setupComplete ? '稍后完成' : '取消'}</Button></span><Button type="submit" variant="secondary" tone="inverse" className="min-w-20" disabled={!canSave || save.isPending}>{save.isPending ? (step === 1 ? '验证中' : '保存中') : agentCapabilitiesPending ? '读取模型中' : step === 1 ? '下一步' : '完成配置'}</Button></Dialog.Footer>
    </form>
  </Dialog>
  <ConfirmDialog open={Boolean(pendingLeave)} title="放弃未保存的机器人配置？" description="离开后，当前未保存的更改将丢失。" confirmLabel="放弃更改并离开" onCancel={() => setPendingLeave(undefined)} onConfirm={() => { const leave = pendingLeave; discardApproved.current = true; setPendingLeave(undefined); setBaseline(draftSignature); onLeaveGuardChange?.(undefined); leave?.(); }}/>
  <ConfirmDialog
    open={Boolean(confirmation)}
    tone={confirmation === 'delete' ? 'danger' : 'warning'}
    title={confirmation === 'delete' ? '删除机器人配置？' : confirmation === 'incomplete' ? '稍后再完成配置？' : '放弃未保存的配置？'}
    description={confirmation === 'delete' ? `将删除“${current?.name ?? '当前机器人'}”的凭证、监听和风险控制配置。已有任务记录不会删除。` : confirmation === 'incomplete' ? 'Agent 配置尚未完成。若已开启监听，机器人仍会接收消息，并提示发送人补充运行配置。' : '当前填写的机器人信息尚未保存，关闭后需要重新填写。'}
    confirmLabel={confirmation === 'delete' ? '确认删除' : confirmation === 'incomplete' ? '稍后完成' : '放弃修改'}
    busy={confirmation === 'delete' && remove.isPending}
    error={confirmation === 'delete' && remove.error ? remove.error.message : undefined}
    onCancel={() => { if (!remove.isPending) setConfirmation(undefined); }}
    onConfirm={() => { if (confirmation === 'delete') remove.mutate(); else { setConfirmation(undefined); discardApproved.current = true; onLeaveGuardChange?.(undefined); onClose(); } }}
  />
  </>;
}
