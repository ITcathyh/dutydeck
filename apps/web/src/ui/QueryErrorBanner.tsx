import type { ReactNode } from 'react';
import { Banner } from './primitives';

/** 查询失败的红色横幅，带「重试」按钮重新拉取该查询。 */
export function QueryErrorBanner({ query, children, actionLabel = '重试', busy }: {
  query: { refetch(): unknown };
  children: ReactNode;
  actionLabel?: string;
  busy?: boolean;
}) {
  return <Banner tone="danger" action={{ label: actionLabel, busy, onClick: () => void query.refetch() }}>{children}</Banner>;
}
