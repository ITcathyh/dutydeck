import { useMemo } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { GroupBinding } from '@dutydeck/shared';
import { groupBotDraftKey, initialDraftFromBinding, presentationInputError, presentationOverrideFromDraft } from './group-draft';
import { reconcileAfterSave } from '../draft-save';
import { queryKeys } from '../../queries';
import { api, isApiConflict, type ManagedGroupBot } from '../../api';
import { useDraftStore, type GroupBotDraft } from '../draft-store';
import { toastStore } from '../../ui/useToasts';
import { errorMessage } from '../../lib/errors';

/** 一次保存提交所固定下来的东西。见 saveMutation 的注释。 */
type GroupSaveVariables = { key: string; appId: string; chatId: string; draft: GroupBotDraft };

export function useGroupSave({ activeBotEntry, activeChatId, activeGroupKey, groupsQuery }: {
  activeBotEntry: ManagedGroupBot | undefined;
  activeChatId: string | undefined;
  activeGroupKey: string | undefined;
  groupsQuery: { refetch(): Promise<unknown> };
}) {
  const qc = useQueryClient();

  /* 草稿在模块级 store 里，切走视图不丢；理由见 draft-store.ts 头注释。 */
  const drafts = useDraftStore(state => state.groupBotDrafts);
  const conflicts = useDraftStore(state => state.groupBotConflicts);
  const setGroupBotDraft = useDraftStore(state => state.setGroupBotDraft);
  const clearGroupBotDraft = useDraftStore(state => state.clearGroupBotDraft);
  const setGroupBotConflict = useDraftStore(state => state.setGroupBotConflict);

  const editingAppId = activeBotEntry?.appId;
  // 草稿按 group.key 分键，不按 chatId：跨租户同 ID 不能共用一份草稿。
  const draftKey = activeGroupKey && editingAppId ? groupBotDraftKey(activeGroupKey, editingAppId) : '';

  // 当前草稿
  const currentDraft: GroupBotDraft | undefined = useMemo(() => {
    if (!draftKey || !activeBotEntry) return undefined;
    return drafts[draftKey] ?? initialDraftFromBinding(activeBotEntry.binding);
  }, [draftKey, activeBotEntry, drafts]);

  const updateDraft = (patch: Partial<GroupBotDraft>) => {
    if (!draftKey || !currentDraft) return;
    setGroupBotDraft(draftKey, { ...currentDraft, ...patch });
  };

  const resetDraft = () => {
    if (draftKey) clearGroupBotDraft(draftKey);
  };

  /*
    冲突后「放弃修改并载入最新」必须真的重新请求：只清草稿会回落到缓存里那份
    已经过期的绑定——正是它触发了 409，用户对着旧值改完再存还是 409。
  */
  const discardAndReload = async () => {
    resetDraft();
    await groupsQuery.refetch();
  };

  // 检查是否有未保存修改
  const presentationError = currentDraft ? presentationInputError(currentDraft) : undefined;
  const isDirty = useMemo(() => {
    if (!activeBotEntry || !currentDraft) return false;
    const initial = initialDraftFromBinding(activeBotEntry.binding);
    return JSON.stringify(initial) !== JSON.stringify(currentDraft);
  }, [activeBotEntry, currentDraft]);

  /*
    保存群内某个 Bot 的设置。

    **提交对象由 variables 固定，不读闭包里的 activeChatId / editingAppId /
    currentDraft / draftKey。**

    请求在飞的时候用户可以切到另一个群、或同一个群里的另一个 Bot：那一刻
    draftKey 已经指向别的对象，而回调仍在为上一次提交执行。读闭包会把 A 的成功
    清掉 B 的草稿、把 A 的 409 贴到 B 的编辑器上。

    另一半是「保存期间继续编辑同一个对象」：成功后只在草稿内容与提交内容一致时
    才清，不一致就保留新改动，并把 baseRevision 换成这次保存后的新版本——否则
    下一次保存会带着过期的 expectedRevision，撞出一个本不该有的 409。
  */
  const saveMutation = useMutation({
    mutationFn: async ({ appId, chatId, draft }: GroupSaveVariables) => {
      const patch: Partial<GroupBinding> = {
        agentOverride: draft.agentMode === 'set' && draft.agentValue.trim()
          ? { mode: 'set', value: draft.agentValue.trim() }
          : { mode: 'inherit' },
        workspaceOverride: draft.workspaceMode === 'set' && draft.workspaceValue.trim()
          ? { mode: 'set', value: draft.workspaceValue.trim() }
          : { mode: 'inherit' },
        modelOverride: draft.modelMode === 'set' && draft.modelValue.trim()
          ? { mode: 'set', value: draft.modelValue.trim() }
          : draft.modelMode === 'clear'
          ? { mode: 'clear' }
          : { mode: 'inherit' },
        reasoningOverride: draft.reasoningMode === 'set' && draft.reasoningValue.trim()
          ? { mode: 'set', value: draft.reasoningValue.trim() }
          : draft.reasoningMode === 'clear'
          ? { mode: 'clear' }
          : { mode: 'inherit' },
        routingOverride: {
          groupReplyMode: draft.groupReplyMode === 'inherit'
            ? { mode: 'inherit' }
            : { mode: 'set', value: draft.groupReplyMode },
          mentionPolicy: draft.mentionPolicy === 'inherit'
            ? { mode: 'inherit' }
            : { mode: 'set', value: draft.mentionPolicy }
        },
        groupToolsOverride: {
          read: draft.toolRead,
          discover: draft.toolDiscover,
          send: draft.toolSend
        },
        // 「机器人在本群说多少话」：逐字段覆盖 Bot 级呈现设置，没动过的项保持 inherit。
        presentationOverride: presentationOverrideFromDraft(draft),
        /*
          谁能在本群使用这个 Bot。这一项与 oncall / 角色是三件不同的事：
          accessOverride 决定「本群的访问范围」，角色决定「具体某个人能做什么」，
          oncall 只表达值班行为。只靠后两者就等于没有群级访问范围可配。

          principalIds 只在 allowlist 下有意义（shared 的 schema 会拒绝其他组合），
          所以别的模式一律送空数组。
        */
        accessOverride: {
          mode: draft.accessMode,
          principalIds: draft.accessMode === 'allowlist' ? draft.accessPrincipalIds : []
        },
        oncall: draft.oncall
      };

      return api.updateGroupBotBinding(appId, chatId, {
        /*
          用编辑起点的版本，不是当下 binding.revision：群列表每 15 秒刷新一次，
          别人保存过之后再拿刷新到的版本提交，CAS 会放行并覆盖对方的修改。
        */
        expectedRevision: draft.baseRevision,
        patch,
        roleChanges: draft.roleChanges.length > 0 ? draft.roleChanges : undefined
      });
    },
    onSuccess: (result, variables) => {
      const { key, draft } = variables;
      const latest = useDraftStore.getState().groupBotDrafts[key];
      reconcileAfterSave(latest, draft, result?.binding?.revision, () => clearGroupBotDraft(key), rebased => {
        setGroupBotDraft(key, {
          ...rebased,
          roleChanges: rebased.roleChanges.filter(change => !draft.roleChanges.includes(change)).map(change => change.kind === 'update'
            ? { ...change, expectedRevision: result.roles.find(role => role.id === change.id)?.revision ?? change.expectedRevision } : change)
        });
        setGroupBotConflict(key, undefined);
      });
      void qc.invalidateQueries({ queryKey: queryKeys.managementGroups() });
      if (!result) return;
      toastStore.push({
        kind: result.applied ? 'success' : 'info',
        key: `save-group-${key}`,
        title: '群内 Bot 配置已保存',
        description: result.applied ? '执行设置用于新话题，权限立即生效。' : result.error ?? '配置已保存，请同步群聊以确认是否生效。'
      });
    },
    onError: (error: unknown, variables) => {
      const { key } = variables;
      if (isApiConflict(error)) {
        setGroupBotConflict(key, error.message);
        toastStore.push({
          kind: 'error',
          key: `conflict-group-${key}`,
          title: '保存遇到并发冲突',
          description: error.message
        });
      } else {
        toastStore.push({
          kind: 'error',
          key: `error-group-${key}`,
          title: '保存群配置失败',
          description: errorMessage(error)
        });
      }
    }
  });

  /** 提交当前对象。variables 在这里定格，之后切走也不影响这次请求的归属。 */
  const submitSave = () => {
    if (!activeChatId || !editingAppId || !currentDraft || !draftKey) return;
    saveMutation.mutate({ key: draftKey, appId: editingAppId, chatId: activeChatId, draft: currentDraft });
  };

  /** 只有「正在保存的就是当前这个对象」时才显示忙碌态。 */
  const savingThisBot = saveMutation.isPending && saveMutation.variables?.key === draftKey;

  return {
    conflicts,
    editingAppId,
    draftKey,
    currentDraft,
    updateDraft,
    resetDraft,
    discardAndReload,
    presentationError,
    isDirty,
    submitSave,
    savingThisBot
  };
}
