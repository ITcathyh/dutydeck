import { realpathSync } from 'node:fs';
import { claudeDataDir, codexHome } from '@dutydeck/pty-driver';
import { childEnvironment } from '@dutydeck/shared/child-environment';
import { botAppIdOfSession, supportsAgentModelService, type AccountQuota, type AgentConfig, type RepositoryBundle, type Session, type SessionUsageSnapshot } from '@dutydeck/shared';
import { usageClientOf } from './session-usage.js';

/** 每个账号只看最近这么多个会话：窗口用量随账号走，越新的会话读数越新。 */
const RECENT_SESSIONS = 5;
const TTL_MS = 60_000;
/** 环境变量或模型服务设置里单独给了凭据、网关地址的 Agent，用的不一定是登录目录里的账号。 */
const OWN_SERVICE = /^(?:ANTHROPIC|OPENAI|CODEX|CLAUDE_CODE)_.*(?:API_KEY|TOKEN|BASE_URL)$|^CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$/;

export interface AccountQuotaOptions {
  env?: NodeJS.ProcessEnv;
  snapshot(sessionId: string): Promise<SessionUsageSnapshot>;
  /** Claude 在模型服务设置里单独配置了凭据时返回它属于哪一级。 */
  ownCredential(agent: AgentConfig, appId?: string): Promise<'bot' | 'agent' | undefined>;
  now?(): number;
}

const realRoot = (path: string) => { try { return realpathSync(path); } catch { return path; } };

/**
 * 各 Agent 账号的窗口用量，只读会话里已有的上报，不向供应商发请求。
 * 只有确定共用同一个登录目录（内置 Agent、同一客户端、没有单独凭据或 profile）的才合并成一个账号，其余每个 Agent 各算一个。
 */
export function createAccountQuotas(repos: Pick<RepositoryBundle, 'agents' | 'sessions'>, options: AccountQuotaOptions) {
  const now = options.now ?? Date.now;
  const accountOf = async (session: Session, agent: AgentConfig) => {
    const client = usageClientOf(session, agent);
    if (client !== 'codex' && client !== 'claude') return { key: `agent:${agent.id}` };
    const appId = botAppIdOfSession(session);
    const own = await options.ownCredential(agent, appId);
    if (own === 'bot') return { key: `agent:${agent.id}:${appId}`, client, appId };
    const env: Record<string, string | undefined> = childEnvironment(options.env ?? process.env, agent.env, ...(session.protocol === 'pty-cli' ? [{ stripClaude: true }] : []));
    if (own || !agent.builtin || session.codexProfile || agent.codexProfile || Object.entries(env).some(([name, value]) => OWN_SERVICE.test(name) && value && value !== '0')) return { key: `agent:${agent.id}`, client };
    return { key: `${client}:${realRoot(client === 'claude' ? claudeDataDir(env) : codexHome(env))}`, client };
  };

  const read = async (): Promise<Array<{ key: string; account: AccountQuota }>> => {
    const agents = new Map((await repos.agents.list()).map(agent => [agent.id, agent]));
    const groups = new Map<string, { account: AccountQuota; sessions: string[] }>();
    for (const session of (await repos.sessions.list()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
      const agent = agents.get(session.agentId);
      // 子步骤会话沿用哪个机器人的凭据要顺着父会话查，说不准就不拿它的读数。
      if (!agent || supportsAgentModelService(agent) && session.source && session.source !== 'web' && !botAppIdOfSession(session)) continue;
      const { key, ...account } = await accountOf(session, agent);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { account: { ...account, agents: [], windows: {} }, sessions: [] });
      if (!group.account.agents.some(item => item.id === agent.id)) group.account.agents.push({ id: agent.id, name: agent.name });
      if (account.client && group.sessions.length < RECENT_SESSIONS) group.sessions.push(session.id);
    }
    return Promise.all([...groups].map(async ([key, { account, sessions }]) => {
      for (const { rateLimits } of await Promise.all(sessions.map(options.snapshot))) {
        for (const name of ['fiveHour', 'sevenDay'] as const) {
          const window = rateLimits?.[name], current = account.windows[name];
          if (window && (!current || Date.parse(window.observedAt) > Date.parse(current.observedAt))) account.windows[name] = window;
        }
      }
      return { key, account };
    }));
  };

  let cached: { at: number; value: ReturnType<typeof read> } | undefined;
  const all = () => {
    if (cached && now() - cached.at < TTL_MS) return cached.value;
    const entry = { at: now(), value: read() };
    cached = entry;
    // 失败不缓存，下次再读。
    entry.value.catch(() => { if (cached === entry) cached = undefined; });
    return entry.value;
  };
  return {
    list: async () => (await all()).map(item => item.account),
    /** 会话所用账号；还没有数据的账号返回空窗口，非 Claude Code / Codex 的 Agent 返回 undefined。 */
    forSession: async (session: Session): Promise<AccountQuota | undefined> => {
      const agent = await repos.agents.get(session.agentId);
      if (!agent) return undefined;
      const { key, ...account } = await accountOf(session, agent);
      if (!account.client) return undefined;
      return (await all()).find(item => item.key === key)?.account ?? { ...account, agents: [{ id: agent.id, name: agent.name }], windows: {} };
    }
  };
}
export type AccountQuotas = ReturnType<typeof createAccountQuotas>;

const shortTime = (at: string | number) => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** /status 里的一行。窗口已重置而没有新读数的写未知，不拿旧百分比充数。 */
export function accountQuotaLine({ windows }: AccountQuota, now = Date.now()): string {
  const readings = ([['5 小时', windows.fiveHour], ['7 天', windows.sevenDay]] as const).map(([label, window]) => !window ? `${label}未知`
    : window.resetsAt * 1000 <= now ? `${label}未知（已在 ${shortTime(window.resetsAt * 1000)} 重置，还没有新数据）`
    : `${label}已用 ${Number(window.usedPercent.toFixed(1))}%（${shortTime(window.resetsAt * 1000)} 重置，数据截至 ${shortTime(window.observedAt)}）`);
  return `**账号额度**：${windows.fiveHour || windows.sevenDay ? `${readings.join('；')}。时间为北京时间` : '未知，这个账号还没有上报过用量'}。`;
}
