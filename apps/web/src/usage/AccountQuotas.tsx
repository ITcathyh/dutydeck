import { useQuery } from '@tanstack/react-query';
import type { AccountQuota, RateLimitWindow } from '@dutydeck/shared';
import { formatZhDateTime24h } from '../lib/format-time';
import { usageAccountsQuery } from '../queries';
import { QueryErrorBanner } from '../ui/QueryErrorBanner';
import { Card } from '../ui/primitives';

const clients = { codex: 'Codex', claude: 'Claude Code' } as const;
function WindowReading({ label, window }: { label: string; window?: RateLimitWindow }) {
  const reset = window && formatZhDateTime24h(window.resetsAt * 1000);
  return <p className="text-caption text-secondary">{label}：{!window ? '未知' : window.resetsAt * 1000 <= Date.now() ? `未知（已在 ${reset} 重置，还没有新数据）`
    : <><strong className="font-medium text-primary">已用 {Number(window.usedPercent.toFixed(1))}%</strong>，{reset} 重置，数据截至 {formatZhDateTime24h(window.observedAt)}</>}</p>;
}

/** 各 Agent 账号的 5 小时、7 天窗口。只展示 Agent 自己上报过的读数，没有就写未知。 */
export function AccountQuotas({ botName }: { botName(appId?: string): string }) {
  const accounts = useQuery(usageAccountsQuery());
  const title = ({ client, appId, agents }: AccountQuota) => `${agents.map(agent => agent.name).join('、')}${client ? ` · ${clients[client]} 账号` : ''}${appId ? `（${botName(appId)} 单独配置的凭据）` : ''}`;
  return <Card as="section" padding="md" className="space-y-2" aria-label="账号额度">
    <h3 className="text-body font-semibold">账号额度</h3>
    <p className="text-caption text-secondary">数据来自各 Agent 最近几个会话的上报，不会主动向供应商查询。确定共用同一个登录目录的 Agent 合并成一行，其余分开列出，可能是同一个账号。</p>
    {accounts.isError ? <QueryErrorBanner query={accounts}>账号额度读取失败：{accounts.error.message}</QueryErrorBanner>
      : accounts.data && (accounts.data.accounts.length ? <ul className="divide-y divide-subtle rounded-md border border-subtle bg-surface">
        {accounts.data.accounts.map(account => <li key={`${account.appId}:${account.agents.map(agent => agent.id).join(':')}`} className="space-y-1 p-3">
          <p className="break-all text-body text-primary">{title(account)}</p>
          {account.client ? <><WindowReading label="5 小时" window={account.windows.fiveHour}/><WindowReading label="7 天" window={account.windows.sevenDay}/></>
            : <p className="text-caption text-secondary">未知：这个 Agent 不上报账号额度。</p>}
        </li>)}
      </ul> : <p className="text-caption text-secondary">还没有 Agent 会话，暂无数据。</p>)}
  </Card>;
}
