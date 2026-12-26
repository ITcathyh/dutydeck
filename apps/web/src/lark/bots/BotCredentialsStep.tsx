import { Bot, Check, Eye, EyeOff, FolderOpen, Plus, Trash2, Wrench } from 'lucide-react';
import { minPinAfterSeconds, minUrgentThresholdSeconds } from './wizard-draft';
import { Switch } from './WizardSwitch';
import type { LarkBotWizard } from './useLarkBotWizard';
import { botSettingFields } from '../../settings/settings-search';
import { Banner, Button, Field, IconButton, Input } from '../../ui/primitives';
import { MemberNameTagInput } from './MemberNameTagInput';
import { LarkAppCreationPanel } from './LarkAppCreationPanel';

export function BotCredentialsStep({ ctl }: { ctl: LarkBotWizard }) {
  const { current, creationNeedsSetup, openPlatformJob, onAppCreated, setCreationBusy, creationBusy, configurationBusy, name, setField, setOpenPlatformJobId, showSecret, setShowSecret, startOpenPlatformSetup, capabilities, pickWorkspace, webBaseUrlReachability, invalidWorkspaceAliases, reminderErrors, inspect } = ctl;
  const { appId, appSecret, workspace, webBaseUrl, webMobileReachable, workspaceAliasRows, verificationCommand, structuredAskCards, compactTrace, resultCardImages, showAgentName, groupCardMention, notifyMentionAction, notifyMentionDone, notifyQuietHours, completionReactionOnly, urgentEnabled, urgentThresholdSeconds, urgentMaxPerHourPerChat, pinLongTasks, pinAfterSeconds, restrictUsers, allowedUserNames, allowedBotNames, peerBotsAllowed, pushIntervalMs, traceLimit } = ctl.draftValues;
  return (
    <>
      {current?.appId === creationNeedsSetup && openPlatformJob.data?.status !== 'completed' && <Banner tone="warning">应用已创建，自动配置尚未完成。请先点击“自动配置”，或到飞书后台核对权限和发布状态。</Banner>}
      {!current && <LarkAppCreationPanel onCreated={onAppCreated} onBusyChange={setCreationBusy}/>}
      <fieldset disabled={creationBusy || configurationBusy} className="space-y-3.5 disabled:opacity-50">
      {!current && <h3 className="text-caption font-semibold text-secondary">已有飞书应用？填写凭据手动绑定</h3>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="机器人名称"><Input value={name} readOnly placeholder="校验凭证后自动识别" className="bg-muted font-mono text-subtle"/></Field>
        <Field htmlFor={botSettingFields.appId.anchor} label={botSettingFields.appId.label}><Input name="appId" value={appId} onChange={event => { setField('appId', event.target.value); setField('name', ''); setOpenPlatformJobId(''); }} placeholder="cli_xxx" autoComplete="off" className="font-mono"/></Field>
      </div>
      {/*
        🔒 凭据只写不读。

        `appSecret` 草稿恒以 '' 起步（hydrate 时 draftFromBot 也显式置空），编辑
        已有 bot 时只用 placeholder「已保存」表示后端存着一份，**绝不回填明文**。
        留空提交 = 保持不变，由 save 的 mutationFn 里那段
        `...(appSecret.trim() ? { appSecret } : {})` 保证——键根本不进请求体。
        这套语义一行都不许改，测试有对应守卫。
      */}
      <Field htmlFor={botSettingFields.appSecret.anchor} label={botSettingFields.appSecret.label} hint={current?.credentialUnavailable ? '本次只补回 App Secret，其他设置保留。' : current ? '留空不修改' : undefined}>
        <span className="relative block">
          <Input value={appSecret} onChange={event => setField('appSecret', event.target.value)} type={showSecret ? 'text' : 'password'} placeholder={current && !current.credentialUnavailable ? '已保存' : '输入 App Secret'} autoComplete="new-password" className="pr-10 font-mono"/>
          {/* IconButton 是 40×40，套进 40px 高的输入框会撑破它；这里保留手写按钮，
              但命中区做到 40×40（契约 §9），输入框补 pr-10 让出位置。 */}
          <button type="button" onClick={() => setShowSecret(value => !value)} aria-label={showSecret ? '隐藏 Secret' : '显示 Secret'} className="absolute right-0 top-0 grid h-10 w-10 place-items-center rounded-md text-subtle hover:bg-hover hover:text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring">{showSecret ? <EyeOff size={13}/> : <Eye size={13}/>}</button>
        </span>
      </Field>
      <div className="rounded-lg bg-muted p-3">
        <div className="flex items-start gap-3"><div className="min-w-0 flex-1"><div className="text-caption font-semibold text-primary">自动配置飞书能力</div><p className="mt-0.5 text-caption text-subtle">一次配置消息、群聊、附件、联系人、长连接事件与卡片回调，共 16 项必要权限，并保留当前应用可见范围后发布。</p></div><div className="flex shrink-0 items-center gap-1"><Button variant="secondary" size="sm" icon={<Wrench size={11}/>} loading={startOpenPlatformSetup.isPending || ['preparing', 'configuring'].includes(openPlatformJob.data?.status ?? '')} disabled={!appId.trim() || ['waiting_for_scan'].includes(openPlatformJob.data?.status ?? '')} onClick={() => startOpenPlatformSetup.mutate(false)}>{openPlatformJob.data?.status === 'failed' ? '重试' : openPlatformJob.data?.status === 'completed' ? '重新配置' : '自动配置'}</Button>{openPlatformJob.data?.status === 'failed' && <Button variant="ghost" size="sm" disabled={startOpenPlatformSetup.isPending} onClick={() => startOpenPlatformSetup.mutate(true)}>更换账号</Button>}</div></div>
        {openPlatformJob.data?.status === 'waiting_for_scan' && openPlatformJob.data.qrDataUrl && <div className="mt-3 flex items-center gap-3 rounded-md bg-surface p-2.5"><img src={openPlatformJob.data.qrDataUrl} alt="飞书开放平台登录二维码" className="h-28 w-28 rounded-md bg-surface"/><div className="text-caption text-subtle"><div className="font-medium text-primary">{openPlatformJob.data.scanConfirmed ? '已扫码，等待飞书确认' : '请用飞书扫码'}</div><div className="mt-1">仅用于登录开发者后台并配置当前 App ID；Cookie 私密保存在本机，不会读取或展示 App Secret。</div></div></div>}
        {openPlatformJob.data?.status === 'configuring' && <div className="mt-2 text-caption text-subtle">正在为 {openPlatformJob.data.accountName ?? '当前账号'} · {openPlatformJob.data.tenantName ?? '当前企业'} 配置并回读验证…</div>}
        {openPlatformJob.data?.status === 'completed' && <div className="mt-2"><Banner tone="success"><div className="flex items-center gap-1.5 font-medium"><Check size={11}/>已为 {openPlatformJob.data.accountName ?? '当前账号'} · {openPlatformJob.data.tenantName ?? '当前企业'} 完成配置并发布</div><div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5"><span>{openPlatformJob.data.result?.scopeCount ?? 16} 项权限</span><span>{openPlatformJob.data.result?.eventCount ?? 1} 个事件</span><span>{openPlatformJob.data.result?.callbackCount ?? 1} 个回调</span>{openPlatformJob.data.result?.versionId && <span className="font-mono">版本 {openPlatformJob.data.result.versionId}</span>}</div></Banner></div>}
        {openPlatformJob.data?.status === 'failed' && <div className="mt-2"><Banner tone="danger">{openPlatformJob.data.error ?? '自动配置失败，请重试'}</Banner></div>}
      </div>
      <Field htmlFor={botSettingFields.workspace.anchor} label={botSettingFields.workspace.label} hint="飞书创建的新任务默认在这个代码目录执行。">
        <span className="flex gap-2">
          <Input value={workspace} onChange={event => setField('workspace', event.target.value)} placeholder="输入运行 Dutydeck 的机器上的绝对路径" className="min-w-0 flex-1 font-mono"/>
          <Button variant="secondary" icon={<FolderOpen size={13}/>} disabled={!capabilities.data?.directoryPicker || pickWorkspace.isPending} onClick={() => pickWorkspace.mutate()}>{capabilities.data?.directoryPicker ? '选择目录' : '手动输入'}</Button>
        </span>
      </Field>
      <details className="rounded-lg bg-muted p-3"><summary className="min-h-10 cursor-pointer py-2 text-caption font-semibold text-secondary">访问范围与高级设置（可选）</summary><div className="mt-3 space-y-3.5">
      <Field htmlFor={botSettingFields.webBaseUrl.anchor} label={botSettingFields.webBaseUrl.label} hint="配置后，飞书卡片底部会显示“查看详情”链接，指向该域名下的任务 Trace 页面。">
        <Input value={webBaseUrl} onChange={event => setField('webBaseUrl', event.target.value)} placeholder="https://dutydeck.example.com" className="font-mono"/>
      </Field>
      <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-web-mobile" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.webMobileReachable.label}</label><div className="mt-0.5 text-caption text-subtle">卡片上的“查看详情”在手机飞书里也会打开这个地址。手机打不开就关掉：卡片不再显示“查看详情”，地址也不保存。</div></div><Switch id="lark-switch-web-mobile" label={botSettingFields.webMobileReachable.label} checked={webMobileReachable} onToggle={() => setField('webMobileReachable', value => !value)}/></div>
      {/* S7：留空或只绑本机/内网时，卡片的“查看详情”在手机上注定打不开，必须就地提示，不做公网兜底。 */}
      {webMobileReachable && webBaseUrlReachability.kind !== 'public' && <Banner tone="warning">{webBaseUrlReachability.message}</Banner>}
      <div className="border-t border-subtle pt-3.5">
        <div className="text-caption font-medium text-secondary" id={botSettingFields.workspaceAliases.anchor} tabIndex={-1}>{botSettingFields.workspaceAliases.label}</div>
        <p className="mt-0.5 text-caption text-subtle">飞书里用 <code>/new --cwd 别名</code> 切换到对应目录；路径必须是绝对路径。留空表示只用上面的默认工作区。</p>
        <div className="mt-2.5 space-y-2">
          {workspaceAliasRows.map((row, index) => <div key={index} className="flex items-center gap-2">
            <Input id={`lark-alias-name-${index}`} aria-label={`别名 ${index + 1}`} value={row.alias} placeholder="别名" className="w-32 shrink-0 font-mono" onChange={event => setField('workspaceAliasRows', rows => rows.map((item, position) => position === index ? { ...item, alias: event.target.value } : item))}/>
            <Input id={`lark-alias-path-${index}`} aria-label={`别名 ${index + 1} 的绝对路径`} value={row.path} placeholder="/绝对/路径" className="font-mono" onChange={event => setField('workspaceAliasRows', rows => rows.map((item, position) => position === index ? { ...item, path: event.target.value } : item))}/>
            <IconButton label={`删除第 ${index + 1} 个别名`} tone="danger" onClick={() => setField('workspaceAliasRows', rows => rows.filter((_, position) => position !== index))}><Trash2 size={13}/></IconButton>
          </div>)}
          <Button variant="secondary" icon={<Plus size={12}/>} onClick={() => setField('workspaceAliasRows', rows => [...rows, { alias: '', path: '' }])}>添加别名</Button>
        </div>
        {invalidWorkspaceAliases.length > 0 && <div className="mt-2"><Banner tone="warning">别名路径必须以 / 开头的绝对路径，否则保存时会被丢弃：{invalidWorkspaceAliases.map(row => row.alias.trim()).join('、')}</Banner></div>}
      </div>
      <Field htmlFor={botSettingFields.verificationCommand.anchor} label={botSettingFields.verificationCommand.label} hint="结果卡的验证状态与“运行验证”按钮依赖它；留空时结果卡不提验证，也不显示该按钮。命令在上面的工作区里执行。">
        <Input value={verificationCommand} onChange={event => setField('verificationCommand', event.target.value)} placeholder="pnpm test" className="font-mono"/>
      </Field>
      <div className="space-y-2.5 border-t border-subtle pt-3.5">
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-structured-ask" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.structuredAskCards.label}</label><div className="mt-0.5 text-caption text-subtle">问答卡渲染单选、多选与输入框等结构化组件；低版本飞书客户端可能不支持，会回退为引用卡片回复。</div></div><Switch id="lark-switch-structured-ask" label={botSettingFields.structuredAskCards.label} checked={structuredAskCards} onToggle={() => setField('structuredAskCards', value => !value)}/></div>
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-compact-trace" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.compactTrace.label}</label><div className="mt-0.5 text-caption text-subtle">执行过程只展示各阶段标题与 Agent 旁白，不展开每条工具调用；关闭后恢复完整执行记录。完整记录可在 Web 查看。</div></div><Switch id="lark-switch-compact-trace" label={botSettingFields.compactTrace.label} checked={compactTrace} onToggle={() => setField('compactTrace', value => !value)}/></div>
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-result-images" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.resultCardImages.label}</label><div className="mt-0.5 text-caption text-subtle">上传并显示结论里引用的本地图片，每张卡最多 8 张。只在完全信任的会话里生效；其他权限模式下发文件要审批，图片保持文字。</div></div><Switch id="lark-switch-result-images" label={botSettingFields.resultCardImages.label} checked={resultCardImages} onToggle={() => setField('resultCardImages', value => !value)}/></div>
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-agent-name" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.showAgentName.label}</label><div className="mt-0.5 text-caption text-subtle">开启后在任务状态右侧显示 Agent 简称角标。</div></div><Switch id="lark-switch-agent-name" label={botSettingFields.showAgentName.label} checked={showAgentName} onToggle={() => setField('showAgentName', value => !value)}/></div>
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-group-mention" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.groupCardMention.label}</label><div className="mt-0.5 text-caption text-subtle">开启后群内结果卡末尾 @ 任务发起人，审批卡与提问卡在卡首 @；私聊不受影响。可在群配置里按群覆盖。</div></div><Switch id="lark-switch-group-mention" label={botSettingFields.groupCardMention.label} checked={groupCardMention} onToggle={() => setField('groupCardMention', value => !value)}/></div>
        {groupCardMention && <div className="space-y-2.5 pl-3">
          <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-notify-action" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.notifyMentionAction.label}</label><div className="mt-0.5 text-caption text-subtle">审批卡、提问卡和结果未知提醒卡。这一档在免打扰时段内也照常 @，挂太久还可以走下面的加急。</div></div><Switch id="lark-switch-notify-action" label={botSettingFields.notifyMentionAction.label} checked={notifyMentionAction} onToggle={() => setField('notifyMentionAction', value => !value)}/></div>
          <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-notify-done" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.notifyMentionDone.label}</label><div className="mt-0.5 text-caption text-subtle">任务完成或失败的结果卡。进度和状态更新从不 @，也不加急。</div></div><Switch id="lark-switch-notify-done" label={botSettingFields.notifyMentionDone.label} checked={notifyMentionDone} onToggle={() => setField('notifyMentionDone', value => !value)}/></div>
        </div>}
        <Field htmlFor={botSettingFields.notifyQuietHours.anchor} label={botSettingFields.notifyQuietHours.label} hint="形如 22:00-08:00，可跨零点，按服务所在机器的本地时区；留空不启用。时段内完成通知不 @，需要你操作的消息仍 @，加急推迟到时段结束后再发。">
          <Input value={notifyQuietHours} placeholder="22:00-08:00" className="font-mono" onChange={event => setField('notifyQuietHours', event.target.value)}/>
        </Field>
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-completion-reaction" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.completionReactionOnly.label}</label><div className="mt-0.5 text-caption text-subtle">任务完成时只对原消息贴一个表情，不再发结果卡；想看结果仍可在 Web 里查。可在群配置里按群覆盖。</div></div><Switch id="lark-switch-completion-reaction" label={botSettingFields.completionReactionOnly.label} checked={completionReactionOnly} onToggle={() => setField('completionReactionOnly', value => !value)}/></div>
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-urgent" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.urgentEnabled.label}</label><div className="mt-0.5 text-caption text-subtle">审批卡或提问卡挂太久时，给该回答的那个人推一条飞书应用内加急，免打扰也会亮屏。只加急要回答的人，不会加急全群。</div></div><Switch id="lark-switch-urgent" label={botSettingFields.urgentEnabled.label} checked={urgentEnabled} onToggle={() => setField('urgentEnabled', value => !value)}/></div>
        {urgentEnabled && <div className="flex gap-2 pl-3">
          <div className="flex-1"><Field htmlFor={botSettingFields.urgentThresholdSeconds.anchor} label={botSettingFields.urgentThresholdSeconds.label} hint={`留空用默认的 10 分钟；最少 ${minUrgentThresholdSeconds} 秒。`}>
            <Input inputMode="numeric" value={urgentThresholdSeconds} placeholder="600" onChange={event => setField('urgentThresholdSeconds', event.target.value)}/>
          </Field></div>
          <div className="flex-1"><Field htmlFor={botSettingFields.urgentMaxPerHourPerChat.anchor} label={botSettingFields.urgentMaxPerHourPerChat.label} hint="留空用默认的 3 次。">
            <Input inputMode="numeric" value={urgentMaxPerHourPerChat} placeholder="3" onChange={event => setField('urgentMaxPerHourPerChat', event.target.value)}/>
          </Field></div>
        </div>}
        <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-pin" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.pinLongTasks.label}</label><div className="mt-0.5 text-caption text-subtle">任务跑够设定时长后把进度卡置顶到会话顶部，任务结束自动取消置顶。置顶会出现在所有群成员的会话里。</div></div><Switch id="lark-switch-pin" label={botSettingFields.pinLongTasks.label} checked={pinLongTasks} onToggle={() => setField('pinLongTasks', value => !value)}/></div>
        {pinLongTasks && <div className="pl-3">
          <Field htmlFor={botSettingFields.pinAfterSeconds.anchor} label={botSettingFields.pinAfterSeconds.label} hint={`留空用默认的 10 分钟；最少 ${minPinAfterSeconds} 秒。`}>
            <Input inputMode="numeric" value={pinAfterSeconds} placeholder="600" onChange={event => setField('pinAfterSeconds', event.target.value)}/>
          </Field>
        </div>}
        {reminderErrors.length > 0 && <Banner tone="warning">{reminderErrors.join('')}</Banner>}
      </div>
      {!current && <Button variant="secondary" fullWidth icon={<Bot size={12}/>} loading={inspect.isPending} disabled={!appId.trim() || !appSecret.trim()} onClick={() => inspect.mutate()}>校验凭证并识别机器人名称</Button>}
      <div className="border-t border-subtle pt-3.5">
        <div className="flex items-start justify-between gap-3"><div><div className="text-caption font-medium text-secondary" id={botSettingFields.allowedUserNames.anchor} tabIndex={-1}>{botSettingFields.allowedUserNames.label}</div><p className="mt-0.5 text-caption text-subtle">输入飞书真实姓名；保存时解析为稳定的 open_id，不读取邮箱。</p></div><div className="flex shrink-0 rounded-md bg-muted p-0.5"><button type="button" onClick={() => setField('restrictUsers', false)} className={`min-h-10 rounded-sm px-2 text-caption font-medium ${!restrictUsers ? 'bg-surface text-primary shadow-card' : 'text-subtle'}`}>所有人</button><button type="button" onClick={() => setField('restrictUsers', true)} className={`min-h-10 rounded-sm px-2 text-caption font-medium ${restrictUsers ? 'bg-surface text-primary shadow-card' : 'text-subtle'}`}>指定成员</button></div></div>
        {restrictUsers && <div className="mt-3 space-y-2.5">
          {Boolean(current?.allowedEmails.length && !current.allowedUsers.length) && <Banner tone="warning">检测到旧邮箱白名单。请重新填写真实姓名；保存后将迁移为 open_id 白名单并停止查询通讯录。</Banner>}
          <div><div className="text-caption font-medium text-subtle">成员真实姓名</div><MemberNameTagInput value={allowedUserNames} onChange={value => setField('allowedUserNames', value)} placeholder="输入姓名后按 Enter"/><p className="mt-1 text-caption text-subtle">支持 Enter、逗号或粘贴多行生成标签。保存时精确匹配；找不到或不同用户同名时不会保存。</p></div>
        </div>}
      </div>
      <div className="border-t border-subtle pt-3.5">
        <div className="flex items-start justify-between gap-3"><div><div className="text-caption font-medium text-secondary" id={botSettingFields.allowedBotNames.anchor} tabIndex={-1}>{botSettingFields.allowedBotNames.label}</div><p className="mt-0.5 text-caption text-subtle">输入机器人名称；保存时在群成员中解析为 open_id。名单里的机器人不论上方是否限定成员都受信：能执行 /new、/cancel 等会话命令，没 @ 的消息在按需、积极档里和真人一样判定；改权限、记忆和审批的命令仍只限人类。已配置的群协作 peer 机器人默认受信，无需填写。</p></div></div>
        <div className="mt-3 space-y-2.5">
          <div><div className="text-caption font-medium text-subtle">机器人名称</div><MemberNameTagInput value={allowedBotNames} onChange={value => setField('allowedBotNames', value)} placeholder="输入机器人名称后按 Enter"/><p className="mt-1 text-caption text-subtle">留空则只有 peer 机器人受信（需下方开关开启）。</p></div>
          <div className="flex items-center rounded-md bg-surface px-3 py-2 shadow-card"><div className="min-w-0"><label htmlFor="lark-switch-peer-bots" className="cursor-pointer text-caption font-medium text-primary">{botSettingFields.peerBotsAllowed.label}</label><div className="mt-0.5 text-caption text-subtle">开启后，已配置的群协作 peer 机器人无需加入上方名单即可调用，也算受信机器人；关闭后仅上方名单内的机器人可调用、受信。</div></div><Switch id="lark-switch-peer-bots" label={botSettingFields.peerBotsAllowed.label} checked={peerBotsAllowed} onToggle={() => setField('peerBotsAllowed', value => !value)}/></div>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field htmlFor={botSettingFields.pushIntervalMs.anchor} label={botSettingFields.pushIntervalMs.label} hint="500-20000 ms"><Input type="number" min={500} max={20000} step={100} value={pushIntervalMs} onChange={event => setField('pushIntervalMs', Number(event.target.value))} className="font-mono"/></Field>
        <Field htmlFor={botSettingFields.traceLimit.anchor} label={botSettingFields.traceLimit.label} hint="默认 50；心跳渲染时最多保留最近 N 个执行阶段，超过飞书 24KB / 180 组件限制时仍会自动裁剪较早记录。"><Input type="number" min={1} max={200} step={1} value={traceLimit} onChange={event => setField('traceLimit', event.target.value)} className="font-mono"/></Field>
      </div></div></details>
      </fieldset>
    </>
  );
}
