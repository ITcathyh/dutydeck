import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agentWeightsSchema, type AgentWeight, describeWebBaseUrlReachability, validateHighRiskPattern } from '@dutydeck/shared';
import { initialBotStep, initialDraft, minPinAfterSeconds, minUrgentThresholdSeconds, sameStringList, validQuietHours, wizardDraft, workspaceAliasTable, type Draft } from './wizard-draft';
import { agentModelsQuery, hookSummaryQuery, larkConfigQuery, openPlatformJobQuery, queryKeys, systemCapabilitiesQuery } from '../../queries';
import { saveBodyFromDraft, msFromSeconds } from './bot-settings-form';
import { botSettingFields, type BotSettingField, focusSettingFieldWhenAvailable } from '../../settings/settings-search';
import type { SettingsLeaveGuard } from '../../settings/ControlCenterModal';
import type { LarkSetupTarget } from '../../lib/app-route';
import { api, isApiConflict, type Agent, type LarkAppCreationJob } from '../../api';
import { larkAppSetupStatus, type LarkAppSetupStatus } from '@dutydeck/shared';
import { supportsModelServiceSettings } from '../../agents/agent-model-support';

export function useLarkBotWizard({ agents, target, field, onLeaveGuardChange, onClose }: {
  agents: Agent[];
  target?: LarkSetupTarget;
  field?: string;
  onLeaveGuardChange?(guard: SettingsLeaveGuard | undefined): void;
  onClose(): void;
}) {
  const qc = useQueryClient();
  const config = useQuery(larkConfigQuery());
  const capabilities = useQuery(systemCapabilitiesQuery());
  const [confirmation, setConfirmation] = useState<'incomplete' | 'discard' | 'delete'>();
  const [openPlatformJobId, setOpenPlatformJobId] = useState('');
  const [creationBusy, setCreationBusy] = useState(false);
  const [creationNeedsSetup, setCreationNeedsSetup] = useState('');
  const [creationResult, setCreationResult] = useState<{ appId: string; setup: LarkAppSetupStatus }>();
  const [configurationResult, setConfigurationResult] = useState<{ appId: string; setup: LarkAppSetupStatus }>();
  const hydratedSelection = useRef<string | null>(null);
  const draftRevision = useRef(0);
  const [reloadVersion, setReloadVersion] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const enableListeningAfterNewBot = useRef(false);
  // 还没选过 Agent 的机器人按所选 Agent 给默认确认方式；用户手动改过就不再跟着 Agent 变。
  const permissionFollowsAgent = useRef(false);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null); const [step, setStep] = useState<1 | 2>(1); const [showSecret, setShowSecret] = useState(false);
  const [draft, setDraft] = useState(initialDraft);
  const setField = useCallback(<K extends keyof Draft>(key: K, value: Draft[K] | ((current: Draft[K]) => Draft[K])) =>
    setDraft(current => ({ ...current, [key]: typeof value === 'function' ? (value as (current: Draft[K]) => Draft[K])(current[key]) : value })), []);
  // 机器人名称只读展示，不计入未保存改动。
  const { name, ...draftValues } = draft;
  const { appId, appSecret, workspace, webBaseUrl, verificationCommand, notifyQuietHours, urgentThresholdSeconds, urgentMaxPerHourPerChat, pinAfterSeconds, pushIntervalMs, traceLimit, defaultAgentWeights, defaultModel, permissionMode, preInjectPrompt, decisionAgentId, decisionModel, responseAgentId, responseModel, groupMemoryScope, claudeAutoMemory, memoryAgentId, memoryModel, riskControlMode, highRiskPattern, webMobileReachable, structuredAskCards, compactTrace, resultCardImages, showAgentName, groupCardMention, notifyMentionAction, notifyMentionDone, completionReactionOnly, silentProgress, urgentEnabled, pinLongTasks, peerBotsAllowed, listening, groupToolsEnabled, groupToolsAllowSend, busyTriage, steerOwnMessages, botLoopGuard, memoryEnabled, memoryAutoExtract, workspaceAliasRows, restrictUsers, allowedUserNames, allowedBotNames, defaultAgentId, fallbackAgentId, defaultReasoningEffort, highRiskAllowedUserNames, fallbackModel, fullTrustConfirmed } = draftValues;
  const destination = field && Object.hasOwn(botSettingFields, field) ? botSettingFields[field as BotSettingField] : undefined;
  const [hydratedVersion, setHydratedVersion] = useState(0);
  const [baseline, setBaseline] = useState<string>();
  const [closeAfterSave, setCloseAfterSave] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<(() => void)>();
  const discardApproved = useRef(false);
  const draftSignature = JSON.stringify(draftValues);
  const latestDraftSignature = useRef(draftSignature);
  latestDraftSignature.current = draftSignature;
  useEffect(() => { discardApproved.current = false; }, [draftSignature, field]);
  const dirty = baseline !== undefined && baseline !== draftSignature;
  useEffect(() => { if (hydratedVersion) setBaseline(draftSignature); }, [hydratedVersion]);
  const current = config.data?.bots.find(bot => bot.appId === selectedAppId);
  const currentAllowedUserNames = current?.allowedUsers.map(user => user.name) ?? [];
  const currentHighRiskAllowedUserNames = current?.highRiskAllowedUsers.map(user => user.name) ?? [];
  // Name resolution clears legacy email entries on the server. Keep the name fields
  // out of unrelated saves so existing mixed name/email lists remain intact.
  const allowedUsersChanged = !current
    || appId.trim() !== current.appId
    || !sameStringList(allowedUserNames, currentAllowedUserNames)
    || (!restrictUsers && Boolean(current.allowedUsers.length || current.allowedEmails.length));
  const highRiskAllowedUsersChanged = !current
    || appId.trim() !== current.appId
    || !sameStringList(highRiskAllowedUserNames, currentHighRiskAllowedUserNames);
  const allowedUsersPayload = allowedUsersChanged
    ? { allowedUserNames: restrictUsers ? allowedUserNames : [], allowedEmails: [] }
    : {};
  const highRiskAllowedUsersPayload = highRiskAllowedUsersChanged
    ? { highRiskAllowedUserNames, highRiskAllowedEmails: [] }
    : {};
  // 配置向导里问清手机能不能打开 Web 地址；答不能时不存地址，卡片不显示「查看详情」。
  const webBaseUrlReachability = useMemo(() => describeWebBaseUrlReachability(webBaseUrl), [webBaseUrl]);
  const highRiskPatternValidation = useMemo(() => validateHighRiskPattern(highRiskPattern), [highRiskPattern]);
  const [modelSettingsPending, setModelSettingsPending] = useState(false);
  const [modelSettingsSaving, setModelSettingsSaving] = useState(false);
  const handleModelDirtyChange = useCallback((dirty: boolean, saving = false) => { setModelSettingsPending(dirty); setModelSettingsSaving(saving); }, []);
  const routingAgentIds = [...new Set([defaultAgentId, ...(fallbackAgentId ? [fallbackAgentId] : []), ...defaultAgentWeights.map(row => row.agentId)])];
  const hookOptions = hookSummaryQuery(current?.appId, workspace, defaultAgentId, fallbackAgentId, defaultAgentWeights.map(row => row.agentId), routingAgentIds);
  const hookQueryKey = hookOptions.queryKey;
  const hookStatus = useQuery({ ...hookOptions, enabled: Boolean(current && defaultAgentId && riskControlMode === 'enforced') });
  const agentOptions = useQuery({ ...agentModelsQuery(defaultAgentId, defaultModel || undefined, current?.appId), enabled: Boolean(defaultAgentId) });
  const openPlatformJob = useQuery({ ...openPlatformJobQuery(openPlatformJobId), enabled: Boolean(openPlatformJobId) });
  const setupAppId = current?.appId ?? appId.trim();
  const savedCreation = useQuery({
    queryKey: queryKeys.appCreationSetup(current?.appId),
    queryFn: () => api.larkAppCreationSetup(current!.appId),
    enabled: Boolean(current),
    retry: false,
  });
  useEffect(() => {
    const job = openPlatformJob.data;
    if (job?.status !== 'completed') return;
    setConfigurationResult({ appId: job.appId, setup: larkAppSetupStatus({ status: job.status, skippedScopes: job.result?.skippedScopes, slashCommands: job.slashCommands }) });
  }, [openPlatformJob.data]);
  const manualSetup = configurationResult?.appId === setupAppId ? configurationResult.setup : undefined;
  const creationSetup = savedCreation.data?.setup ?? (creationResult?.appId === setupAppId ? creationResult.setup : undefined);
  const latestSetup = manualSetup ?? creationSetup;
  const startOpenPlatformSetup = useMutation({
    mutationFn: (forceLogin: boolean) => api.startLarkOpenPlatformSetup(appId.trim(), forceLogin),
    onSuccess: job => { setOpenPlatformJobId(job.id); qc.setQueryData(queryKeys.openPlatformJob(job.id), job); }
  });
  const enforcedHookReady = Boolean(hookStatus.data?.supported && hookStatus.data.installed && hookStatus.data.writable && hookStatus.data.nativeReady !== false);
  const legacyHighRiskNeedsMigration = Boolean(riskControlMode !== 'off' && current?.highRiskAllowedEmails.length && !highRiskAllowedUserNames.length);
  useEffect(() => {
    if (!agentOptions.data || agentOptions.isFetching || !defaultReasoningEffort) return;
    if (!agentOptions.data.reasoningEfforts.some(option => option.id === defaultReasoningEffort)) setField('defaultReasoningEffort', '');
  }, [agentOptions.data, agentOptions.isFetching, defaultReasoningEffort]);
  useEffect(() => {
    if (!config.data || selectedAppId !== null) return;
    const initialBot = target && target !== 'new' ? config.data.bots.find(bot => bot.appId === target.appId) : target === 'new' ? undefined : config.data.bots[0];
    setSelectedAppId(target && target !== 'new' ? target.appId : initialBot?.appId ?? '');
    setStep(destination?.step ?? (target ? 1 : initialBotStep(initialBot)));
  }, [config.data, selectedAppId, target]);
  useEffect(() => {
    if (!config.data || selectedAppId === null) return;
    if (hydratedSelection.current === selectedAppId) return;
    hydratedSelection.current = selectedAppId;
    const bot = config.data.bots.find(item => item.appId === selectedAppId);
    setHydratedVersion(version => version + 1);
    draftRevision.current = bot ? bot.revision ?? 1 : 0;
    setOpenPlatformJobId('');
    permissionFollowsAgent.current = !bot?.defaultAgentId;
    setDraft(wizardDraft(bot, agents, config.data.bots.find(item => item.webBaseUrl)?.webBaseUrl, enableListeningAfterNewBot.current));
    enableListeningAfterNewBot.current = false;
  }, [config.data, agents, selectedAppId, reloadVersion]);
  const inspect = useMutation({ mutationFn: () => api.inspectLarkBot({ appId: appId.trim(), appSecret: appSecret.trim() }), onSuccess: result => setField('name', result.appName) });
  const save = useMutation({
    mutationFn: (_submitted: { step: 1 | 2; values: typeof draftValues; signature: string; appId: string; restrictUsers: boolean }) => step === 1
      ? api.saveLarkConfig({ stage: 'lark', expectedRevision: draftRevision.current, ...(current ? { originalAppId: current.appId } : {}), appId: appId.trim(), ...(appSecret.trim() ? { appSecret: appSecret.trim() } : {}), ...saveBodyFromDraft(draft, 'lark'), workspaceAliases: workspaceAliasTable(workspaceAliasRows), verificationCommand: verificationCommand.trim(), webBaseUrl: webBaseUrl.trim(), webMobileReachable, structuredAskCards, groupCardMention, notifyMentionAction, notifyMentionDone, notifyQuietHours: notifyQuietHours.trim(), completionReactionOnly, urgentEnabled, urgentThresholdMs: urgentThresholdMs ?? null, urgentMaxPerHourPerChat: urgentQuota ?? null, pinLongTasks, pinAfterMs: pinAfterMs ?? null, ...allowedUsersPayload, allowedBotNames, peerBotsAllowed, pushIntervalMs, traceLimit: Number(traceLimit), compactTrace, resultCardImages, showAgentName })
      : api.saveLarkConfig({ stage: 'agent', expectedRevision: draftRevision.current, originalAppId: current!.appId,
        ...saveBodyFromDraft(draft, 'agent'), defaultAgentWeights, fullTrustConfirmed, permissionMode, silentProgress, ...highRiskAllowedUsersPayload }),
    onSuccess: (data, submitted) => {
      setBaseline(previous => {
        const saved = previous ? JSON.parse(previous) : {};
        for (const [key, definition] of Object.entries(botSettingFields)) if (definition.step === submitted.step) {
          const stateKey = key === 'workspaceAliases' ? 'workspaceAliasRows' : key === 'replyPolishTimeoutMs' ? 'replyPolishTimeoutSeconds' : key;
          if (Object.hasOwn(submitted.values, stateKey)) saved[stateKey] = submitted.values[stateKey as keyof typeof submitted.values];
        }
        if (submitted.step === 1) { saved.restrictUsers = submitted.restrictUsers; saved.appSecret = ''; }
        return JSON.stringify({ ...submitted.values, ...saved });
      });
      if (submitted.step === 1 && !current) enableListeningAfterNewBot.current = true;
      const savedId = submitted.appId;
      draftRevision.current = data.bots.find(bot => bot.appId === savedId)?.revision ?? 1;
      if (current?.credentialUnavailable) { hydratedSelection.current = null; setReloadVersion(value => value + 1); }
      qc.setQueryData(queryKeys.larkConfig(), data); setSelectedAppId(savedId);
      if (submitted.step === 1) setField('appSecret', '');
      void qc.invalidateQueries({ queryKey: queryKeys.botHooks(savedId) });
      if (submitted.step === 1) setStep(2);
      else if (latestDraftSignature.current === submitted.signature) setCloseAfterSave(true);
    }
  });
  const installHook = useMutation({
    mutationFn: ({ appId, revision, pattern, draft }: { appId: string; revision: number; pattern: string; draft: { workspace: string; defaultAgentId: string; fallbackAgentId: string; defaultAgentWeights: AgentWeight[] }; queryKey: typeof hookQueryKey }) => api.installLarkHook(appId, pattern, revision, draft),
    onSuccess: (_result, variables) => {
      void qc.invalidateQueries({ queryKey: variables.queryKey, exact: true });
    }
  });
  const reload = useMutation({ mutationFn: api.larkConfig, onSuccess: data => {
    hydratedSelection.current = null;
    qc.setQueryData(queryKeys.larkConfig(), data); setReloadVersion(value => value + 1);
    save.reset(); installHook.reset();
  } });
  const configurationBusy = save.isPending || installHook.isPending || reload.isPending;
  const remove = useMutation({ mutationFn: () => api.deleteLarkConfig(current!.appId), onSuccess: data => { qc.setQueryData(queryKeys.larkConfig(), data); const firstBot = data.bots[0]; setSelectedAppId(firstBot?.appId ?? ''); setStep(initialBotStep(firstBot)); setConfirmation(undefined); } });
  const pickWorkspace = useMutation({ mutationFn: api.selectDirectory, onSuccess: result => setField('workspace', result.path) });
  const agentCapabilitiesPending = step === 2 && Boolean(defaultAgentId) && !agentOptions.data && (agentOptions.isLoading || agentOptions.isFetching);
  const agentCapabilitiesReady = step !== 2 || Boolean(agentOptions.data);
  const selectedAgent = agents.find(agent => agent.id === defaultAgentId);
  const claudeModelSettings = supportsModelServiceSettings(selectedAgent, defaultAgentId);
  // ACP 以实测协议为准（auto 可能解析成别的）；Claude 终端模式经权限 hook 在飞书审批。
  const remoteApprovalReady = agentOptions.data?.protocol === 'acp' || agentOptions.data?.source === 'acp' || (selectedAgent?.protocol === 'pty-cli' && selectedAgent.remoteApproval === true);
  const missingTarget = Boolean(selectedAppId && config.data && !current);
  // 服务端会静默丢掉指向相对路径的别名，所以这里必须先挡住：别名存不进去却不报错，
  // 用户下次 `/new --cwd <别名>` 才会发现，那时已经无从追查。
  const invalidWorkspaceAliases = workspaceAliasRows.filter(row => row.alias.trim() && row.path.trim() && !row.path.trim().startsWith('/'));
  // 服务端会直接拒绝越界阈值，所以这里先挡住：填完点保存才被拒是最没必要的一次往返。
  const urgentThresholdMs = msFromSeconds(urgentThresholdSeconds);
  const urgentQuota = urgentMaxPerHourPerChat.trim() ? Number(urgentMaxPerHourPerChat.trim()) : undefined;
  const pinAfterMs = msFromSeconds(pinAfterSeconds);
  const reminderErrors = [
    urgentThresholdSeconds.trim() && (urgentThresholdMs === undefined || urgentThresholdMs < minUrgentThresholdSeconds * 1000) ? `加急等待时间至少 ${minUrgentThresholdSeconds} 秒，留空表示用默认的 10 分钟。` : '',
    urgentMaxPerHourPerChat.trim() && (urgentQuota === undefined || !Number.isInteger(urgentQuota) || urgentQuota < 1) ? '每群每小时加急次数必须是不小于 1 的整数，留空表示用默认的 3 次。' : '',
    notifyQuietHours.trim() && !validQuietHours(notifyQuietHours.trim()) ? '免打扰时段格式应为 22:00-08:00（24 小时制，起止不同），留空表示不启用。' : '',
    pinAfterSeconds.trim() && (pinAfterMs === undefined || pinAfterMs < minPinAfterSeconds * 1000) ? `置顶等待时间至少 ${minPinAfterSeconds} 秒，留空表示用默认的 10 分钟。` : ''
  ].filter(Boolean);
  const canSave = !creationBusy && !configurationBusy && !modelSettingsPending && !missingTarget && (current?.credentialUnavailable
    ? step === 1 && appId.trim() === current.appId && Boolean(appSecret.trim())
    : step === 1
    ? Boolean(appId.trim() && (current || appSecret.trim()) && (!restrictUsers || allowedUserNames.length) && !invalidWorkspaceAliases.length && !reminderErrors.length && Number.isInteger(pushIntervalMs) && pushIntervalMs >= 500 && pushIntervalMs <= 20000)
    : Boolean(current && defaultAgentId && agentWeightsSchema.safeParse(defaultAgentWeights).success && (permissionMode === 'full-trust' ? fullTrustConfirmed : remoteApprovalReady) && agentCapabilitiesReady && (riskControlMode === 'off' || highRiskPatternValidation.valid) && !legacyHighRiskNeedsMigration && (riskControlMode !== 'enforced' || enforcedHookReady)));
  const formError = reload.error ?? save.error ?? remove.error ?? pickWorkspace.error ?? inspect.error ?? startOpenPlatformSetup.error ?? openPlatformJob.error ?? (installHook.variables?.appId === current?.appId ? installHook.error : undefined) ?? (agentOptions.data ? undefined : agentOptions.error) ?? hookStatus.error ?? config.error;
  const revisionConflict = [save.error, installHook.variables?.appId === current?.appId ? installHook.error : undefined].some(error => isApiConflict(error, ['LARK_CONFIG_REVISION_CONFLICT', 'REVISION_CONFLICT']));
  const permissionSettingsUrl = /^cli_[\w-]+$/.test(appId.trim()) ? `https://open.larkoffice.com/app/${encodeURIComponent(appId.trim())}/auth` : undefined;
  const permissionRelatedError = Boolean(formError && /权限|permission|通讯录|邮箱|open[_ ]?id|资源点|visible range/i.test(formError.message));
  const requestLeave = useCallback<SettingsLeaveGuard>(action => {
    if (configurationBusy || remove.isPending || modelSettingsSaving) return false;
    if ((dirty || modelSettingsPending) && !discardApproved.current) { setPendingLeave(() => action); return false; }
    action(); return true;
  }, [configurationBusy, remove.isPending, modelSettingsSaving, modelSettingsPending, dirty]);
  useEffect(() => {
    onLeaveGuardChange?.(dirty || modelSettingsPending || configurationBusy || remove.isPending ? requestLeave : undefined);
    return () => onLeaveGuardChange?.(undefined);
  }, [dirty, modelSettingsPending, configurationBusy, remove.isPending, requestLeave, onLeaveGuardChange]);
  // Close only after the saved baseline and the parent's navigation guard have been updated.
  useEffect(() => {
    if (!closeAfterSave || save.isPending) return;
    setCloseAfterSave(false);
    requestLeave(onClose);
  }, [closeAfterSave, save.isPending, requestLeave, onClose]);
  useEffect(() => {
    if (destination && current && hydratedVersion) setStep(current.credentialUnavailable ? 1 : destination.step);
  }, [field, current?.appId, hydratedVersion]);
  useEffect(() => {
    if (!destination || !current || !hydratedVersion || step !== destination.step || !form.current) return;
    return focusSettingFieldWhenAvailable(form.current, destination.anchor, 'parent' in destination ? botSettingFields[destination.parent].anchor : undefined);
  }, [field, current?.appId, hydratedVersion, step]);
  const requestClose = useCallback(() => {
    const incompleteDraft = Boolean(current && !current.setupComplete && !current.credentialUnavailable);
    const unsavedNewBot = !current && selectedAppId === '' && Boolean(appId.trim() || appSecret.trim() || workspace.trim());
    if (incompleteDraft || unsavedNewBot) { setConfirmation(incompleteDraft ? 'incomplete' : 'discard'); return; }
    requestLeave(onClose);
  }, [appId, appSecret, current, onClose, selectedAppId, workspace, requestLeave]);
  /*
    Escape / 点遮罩关闭的门禁。

    `!confirmation` 是双保险：ConfirmDialog 打开时 Escape 应该只收掉确认框，
    不该连整张填了一半的向导一起关掉。ConfirmDialog 注册在 useEscapeKey 的 LIFO
    栈更上层本来就会先响应，但把条件写在这里，语义不依赖注册顺序。
    提交中（save / remove）不允许关闭：会把一个已发出的写请求丢在半路。
  */
  const dismissible = !pendingLeave && !confirmation && !configurationBusy && !remove.isPending;
  const addBot = () => {
    const focusName = selectedAppId === '' && (appId || appSecret) ? 'appId' : 'newAppName';
    setSelectedAppId('');
    setStep(1);
    requestAnimationFrame(() => form.current?.querySelector<HTMLInputElement>(`input[name="${focusName}"]`)?.focus());
  };
  const onAppCreated = async (job: LarkAppCreationJob & { appId: string }) => {
    const createdAppId = job.appId;
    const configured = job.status === 'completed' || job.status === 'pending_review';
    const latest = await api.larkConfig();
    if (!latest.bots.some(bot => bot.appId === createdAppId)) throw new Error('尚未读取到已创建机器人的配置，请重试连接。');
    enableListeningAfterNewBot.current = configured;
    setCreationNeedsSetup(configured ? '' : createdAppId);
    if (configured || job.setup) setCreationResult({ appId: createdAppId, setup: job.setup ?? larkAppSetupStatus(job) });
    qc.setQueryData(queryKeys.larkConfig(), latest);
    setSelectedAppId(createdAppId);
    setStep(configured ? 2 : 1);
  };

  return {
    current,
    creationNeedsSetup,
    openPlatformJob,
    onAppCreated,
    setCreationBusy,
    creationBusy,
    configurationBusy,
    name,
    appId,
    setField,
    setOpenPlatformJobId,
    appSecret,
    showSecret,
    setShowSecret,
    startOpenPlatformSetup,
    workspace,
    capabilities,
    pickWorkspace,
    webBaseUrl,
    webMobileReachable,
    webBaseUrlReachability,
    workspaceAliasRows,
    invalidWorkspaceAliases,
    verificationCommand,
    structuredAskCards,
    compactTrace,
    resultCardImages,
    showAgentName,
    groupCardMention,
    notifyMentionAction,
    notifyMentionDone,
    notifyQuietHours,
    completionReactionOnly,
    urgentEnabled,
    urgentThresholdSeconds,
    urgentMaxPerHourPerChat,
    pinLongTasks,
    pinAfterSeconds,
    reminderErrors,
    inspect,
    restrictUsers,
    allowedUserNames,
    allowedBotNames,
    peerBotsAllowed,
    pushIntervalMs,
    traceLimit,
    defaultAgentId,
    fallbackAgentId,
    permissionFollowsAgent,
    defaultAgentWeights,
    fallbackModel,
    claudeModelSettings,
    handleModelDirtyChange,
    defaultModel,
    permissionMode,
    remoteApprovalReady,
    selectedAgent,
    fullTrustConfirmed,
    config,
    listening,
    silentProgress,
    agentOptions,
    defaultReasoningEffort,
    draftRevision,
    dirty,
    modelSettingsPending,
    hydratedSelection,
    qc,
    setReloadVersion,
    preInjectPrompt,
    groupToolsEnabled,
    groupToolsAllowSend,
    busyTriage,
    steerOwnMessages,
    botLoopGuard,
    draftValues,
    setDraft,
    selectedAppId,
    decisionAgentId,
    decisionModel,
    responseAgentId,
    responseModel,
    groupMemoryScope,
    memoryEnabled,
    memoryAutoExtract,
    claudeAutoMemory,
    memoryAgentId,
    memoryModel,
    riskControlMode,
    legacyHighRiskNeedsMigration,
    highRiskAllowedUserNames,
    highRiskPatternValidation,
    highRiskPattern,
    requestClose,
    dismissible,
    form,
    canSave,
    save,
    step,
    draftSignature,
    requestLeave,
    discardApproved,
    setSelectedAppId,
    setStep,
    addBot,
    destination,
    missingTarget,
    latestSetup,
    setupFromCreation: !manualSetup,
    hookStatus,
    enforcedHookReady,
    routingAgentIds,
    installHook,
    hookQueryKey,
    formError,
    permissionRelatedError,
    permissionSettingsUrl,
    revisionConflict,
    reload,
    remove,
    setConfirmation,
    agentCapabilitiesPending,
    pendingLeave,
    setPendingLeave,
    setBaseline,
    confirmation
  };
}

export type LarkBotWizard = ReturnType<typeof useLarkBotWizard>;
