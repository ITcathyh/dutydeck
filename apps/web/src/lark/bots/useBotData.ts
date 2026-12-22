import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { larkConfigQuery, managementGroupsQuery, systemCapabilitiesQuery } from '../../queries';

export function useBotData() {
  const larkConfig = useQuery(larkConfigQuery());

  const managedGroups = useQuery(managementGroupsQuery());

  // 原生目录对话框只在 macOS 可用；Linux 上按真实能力隐藏，避免摆一颗必然失败的按钮。
  const systemCapabilities = useQuery(systemCapabilitiesQuery());

  const bots = useMemo(() => larkConfig.data?.bots ?? [], [larkConfig.data]);

  return {
    larkConfig,
    managedGroups,
    systemCapabilities,
    bots
  };
}
