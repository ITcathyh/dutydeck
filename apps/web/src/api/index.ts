import { agentRequests } from './agents';
import { sessionRequests } from './sessions';
import { workItemRequests } from './work-items';
import { automationRequests } from './automation';
import { settingsRequests } from './settings';
import { workspaceRequests } from './workspaces';
import { inboxRequests } from './inbox';
import { memoryRequests } from './memory';
import { teamMemoryRequests } from './team-memory';
import { larkRequests } from './lark';
import { usageRequests } from './usage';
import { pluginRequests } from './plugins';
import { nativeSessionRequests } from './native-sessions';

export const api = {
  ...agentRequests,
  ...sessionRequests,
  ...workItemRequests,
  ...automationRequests,
  ...settingsRequests,
  ...workspaceRequests,
  ...inboxRequests,
  ...memoryRequests,
  ...teamMemoryRequests,
  ...larkRequests,
  ...usageRequests,
  ...pluginRequests,
  ...nativeSessionRequests
};
