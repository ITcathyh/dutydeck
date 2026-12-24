import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { timeLoop } from '@dutydeck/shared';
import { TurnPeople } from '../agent-host/turn-people.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
import type { PluginHost } from '../plugins/host.js';
import type { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import { createTeamMemoryAgent } from '../team-memory/agent-run.js';
import { TeamMemoryDigests } from '../team-memory/digest.js';
import { TeamMemoryOrganizer } from '../team-memory/organizer.js';
import { TeamMemory } from '../team-memory/service.js';
import type { UsageLedger } from '../usage/ledger.js';
import type { ComposeContext } from './context.js';

export function composeTeamMemory({ config, env, repos, log, lifecycle, channel }: ComposeContext, deps: {
  runtime: DutydeckRuntime; pluginHost?: PluginHost; groupManager: LarkGroupManager; usageLedger: UsageLedger; workbenchHttp: ReturnType<typeof createWorkbenchFetch>;
}) {
  const { runtime, pluginHost, groupManager, usageLedger, workbenchHttp } = deps;
  const warn = { warn: (details: Record<string, unknown>, message: string) => log.warn(details, message) };
  const port = channel.createTeamMemoryChannel({ repositories: repos, groups: groupManager, client: bot => channel.createLarkCardService(env, workbenchHttp.fetch, bot),
    ...(env.DUTYDECK_BOT_APP_ID ? { onlyApp: env.DUTYDECK_BOT_APP_ID } : {}) });
  const memory = new TeamMemory({ store: repos.teamMemory, config: repos.config, channel: port, log: warn, ...(pluginHost ? { host: pluginHost } : {}) });
  const organizer = new TeamMemoryOrganizer(memory, createTeamMemoryAgent({ runtime, repos,
    root: join(config.databaseUrl === ':memory:' ? join(tmpdir(), 'dutydeck') : dirname(resolve(config.databaseUrl)), 'team-memory'),
    refusal: appId => usageLedger.backgroundRefusal(appId) }));
  const digests = new TeamMemoryDigests(memory, port);
  const people = new TurnPeople(repos.execution, (appId, messageId) => channel.larkRequestAuthor(repos.config, appId, messageId));
  const person = async (input: { appId: string; sessionId: string; taskId: string }) => {
    const author = await people.author(input.appId, (await people.lineage(input)).request);
    return author && !author.bot ? author.openId : undefined;
  };
  let timer: NodeJS.Timeout | undefined;
  lifecycle.register('teamMemory', () => { clearInterval(timer); return organizer.close(); });
  const start = () => {
    if (env.DUTYDECK_DISABLE_LARK_LISTENER === 'true') return;
    // 整理一批要几分钟，不能让每周卡等它。
    const tick = () => {
      void organizer.tick().catch(error => log.warn({ error }, '团队记忆整理轮询失败'));
      void timeLoop('teamMemory.digest', warn, () => digests.tick()).catch(error => log.warn({ error }, '团队记忆每周卡轮询失败'));
    };
    timer = setInterval(tick, 60_000);
    timer.unref();
    tick();
  };
  return { memory, organizer, digests, person, start: { teamMemory: start } };
}
