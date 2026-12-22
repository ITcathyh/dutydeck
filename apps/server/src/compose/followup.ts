import { timeLoop } from '@dutydeck/shared';
import { FollowupPatrols } from '../followup/patrol.js';
import { FollowupSources } from '../followup/sources.js';
import { FollowupStore } from '../followup/store.js';
import type { PluginHost } from '../plugins/host.js';
import type { PluginCredentialService } from '../plugins/credential-service.js';
import type { UsageLedger } from '../usage/ledger.js';
import type { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
import type { ComposeContext } from './context.js';
import type { composeAutomation } from './automation.js';

export function composeFollowup({ repos, env, log, lifecycle, channel }: ComposeContext, deps: {
  pluginHost?: PluginHost; credentials: PluginCredentialService; groupManager: LarkGroupManager; usageLedger: UsageLedger;
  workbenchHttp: ReturnType<typeof createWorkbenchFetch>;
  authorizeMember: ReturnType<typeof composeAutomation>['automationIntegration']['authorizeMember'];
}) {
  const { pluginHost, credentials, groupManager, usageLedger, workbenchHttp, authorizeMember } = deps;
  const warn = { warn: (details: Record<string, unknown>, message: string) => log.warn(details, message) };
  const patrols = new FollowupPatrols({
    store: new FollowupStore(repos.config), log: warn,
    sources: new FollowupSources({ ...(pluginHost ? { host: pluginHost } : {}), credentials, collaboration: repos.collaboration, log: warn }),
    channel: channel.createFollowupChannel({ repositories: repos, groups: groupManager, client: bot => channel.createLarkCardService(env, workbenchHttp.fetch, bot), authorizeMember,
      usageRefusal: async scope => await usageLedger.refusal(scope.appId, scope.chatId) ?? await usageLedger.automaticRefusal(scope.appId),
      ...(env.DUTYDECK_BOT_APP_ID ? { onlyApp: env.DUTYDECK_BOT_APP_ID } : {}) }),
    // 跨群历史结论接入前，只看本群自己已经办完的同类事项。
    findConclusion: async (scope, signal) => (await repos.collaboration.listFollowups(scope)).filter(item => item.status === 'completed' && item.result && (item.fields.signalKey === signal.key || item.goal.trim() === signal.title.trim()))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.result
  });
  let timer: NodeJS.Timeout | undefined;
  lifecycle.register('followup', () => { clearInterval(timer); return patrols.close(); });
  const start = () => {
    if (env.DUTYDECK_DISABLE_LARK_LISTENER === 'true') return;
    let running = false;
    const tick = () => {
      // 来源读得慢时不叠加下一轮。
      if (running) return;
      running = true;
      void timeLoop('followup.tick', warn, () => patrols.tick()).catch(error => log.warn({ error }, '待办巡检轮询失败')).finally(() => { running = false; });
    };
    timer = setInterval(tick, 60_000);
    timer.unref();
    tick();
  };
  return { patrols, start: { followup: start } };
}
