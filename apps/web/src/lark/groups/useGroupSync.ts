import { useState, useEffect, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '../../queries';
import { api, type LarkBotConfig } from '../../api';
import { toastStore } from '../../ui/useToasts';
import { errorMessage } from '../../lib/errors';

export function useGroupSync({ botsMap }: { botsMap: Map<string, LarkBotConfig> }) {
  const qc = useQueryClient();
  /*
    上一次同步里失败的 Bot。

    留在页面上而不是只发一条 toast：toast 几秒就消失，而「哪个机器人没同步成功」
    是用户接下来要去修的事，得一直看得见。
  */
  const [syncFailures, setSyncFailures] = useState<Array<{ appId: string; name: string; message: string }>>([]);
  const autoSyncedBots = useRef(new Set<string>());
  /*
    同步群聊：**顺序同步全部已配置的 Bot**，不是只同步当前这一个。

    只同步当前 Bot 有个死结：第二个 Bot 还没出现在群列表里，用户就选不到它，
    也就永远同步不了它——它会一直不在列表里。逐个跑完再刷新，谁失败就点名谁，
    成功的那部分照常可见（部分成功不谎报为全部成功，也不因为一个失败就丢弃全部）。
  */
  const syncMutation = useMutation({
    mutationFn: async ({ appIds }: { appIds: string[]; automatic: boolean }) => {
      if (appIds.length === 0) throw new Error('还没有配置飞书 Bot，无法同步群聊');
      const failures: Array<{ appId: string; name: string; message: string }> = [];
      for (const appId of appIds) {
        const name = botsMap.get(appId)?.name || appId;
        try {
          const result = await api.syncGroups(appId);
          // 服务端也可能在 2xx 里报告部分失败，同样要如实计入。
          if (result.error) failures.push({ appId, name, message: result.error });
        } catch (error) {
          failures.push({ appId, name, message: errorMessage(error) });
        }
      }
      return { total: appIds.length, failures };
    },
    onSuccess: async ({ total, failures }, { appIds, automatic }) => {
      // 无论成败都刷新一次：成功的那几个 Bot 的群必须立刻可见。
      await qc.cancelQueries({ queryKey: queryKeys.managementGroups() });
      await qc.invalidateQueries({ queryKey: queryKeys.managementGroups() });
      setSyncFailures(previous => [...previous.filter(failure => !appIds.includes(failure.appId)), ...failures]);
      if (failures.length === 0) {
        if (automatic) return;
        toastStore.push({
          kind: 'success',
          key: 'sync-groups',
          title: `已同步 ${total} 个机器人的群聊`
        });
        return;
      }
      toastStore.push({
        kind: 'error',
        key: 'sync-groups-partial',
        title: failures.length === total ? '群聊同步失败' : `${total - failures.length} 个机器人同步成功，${failures.length} 个失败`,
        description: failures.map(f => `${f.name}：${f.message}`).join('；')
      });
    },
    onError: (error: unknown) => {
      toastStore.push({
        kind: 'error',
        key: 'sync-groups-err',
        title: '群聊同步失败',
        description: errorMessage(error)
      });
    }
  });

  const { mutate: syncGroups, isPending: syncingGroups } = syncMutation;
  useEffect(() => {
    const appIds = [...botsMap.keys()].filter(appId => !autoSyncedBots.current.has(appId));
    if (syncingGroups || !appIds.length) return;
    // 每次进入页面为各 Bot 自动同步一次；空结果或失败由用户重试，避免循环请求。
    for (const appId of appIds) autoSyncedBots.current.add(appId);
    syncGroups({ appIds, automatic: true });
  }, [botsMap, syncingGroups, syncGroups]);

  const needsAutoSync = [...botsMap.keys()].some(appId => !autoSyncedBots.current.has(appId));

  return {
    syncFailures,
    setSyncFailures,
    syncMutation,
    syncingGroups,
    needsAutoSync
  };
}
