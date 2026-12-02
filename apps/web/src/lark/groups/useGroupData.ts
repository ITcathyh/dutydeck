import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { larkConfigQuery, managementGroupsQuery, systemCapabilitiesQuery } from '../../queries';
import type { LarkBotConfig } from '../../api';

export function useGroupData() {
  // 拉取全部 Managed Groups
  const groupsQuery = useQuery(managementGroupsQuery());

  // 拉取全部 Bot 配置，用于获得 Bot 默认值与 Label
  const larkConfig = useQuery(larkConfigQuery());

  // 原生目录对话框只在 macOS 可用；Linux 上按真实能力隐藏。
  const systemCapabilities = useQuery(systemCapabilitiesQuery());

  const botsMap = useMemo(() => {
    const map = new Map<string, LarkBotConfig>();
    for (const b of larkConfig.data?.bots ?? []) {
      map.set(b.appId, b);
    }
    return map;
  }, [larkConfig.data]);

  const groups = useMemo(() => groupsQuery.data?.groups ?? [], [groupsQuery.data]);

  return {
    groupsQuery,
    larkConfig,
    systemCapabilities,
    botsMap,
    groups
  };
}
