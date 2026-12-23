import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { getAuthToken } from '../auth/auth.js';
import { localLoopbackUrl } from '../daemon/local-api-url.js';
import { NodeChatTasks } from '../nodes/chat-tasks.js';
import { NodeDispatchQueue } from '../nodes/dispatches.js';
import { NodeGate } from '../nodes/gate.js';
import { NodeHub } from '../nodes/hub.js';
import { NodeLink } from '../nodes/link.js';
import { databaseIdentity, nodeLinkFile } from '../nodes/link-file.js';
import { INSTALLATION_KEY } from '../nodes/protocol.js';
import { NodeRegistry } from '../nodes/registry.js';
import type { NodeRouteOptions } from '../nodes/routes.js';
import type { UsageLedger } from '../usage/ledger.js';
import type { LarkGroupManager } from '../lark/groups/management.js';
import type { ComposeContext } from './context.js';
import type { composeAuth } from './auth.js';

/** 同一份程序既能当主服务（接受机器连入），也能当远端机器（连到别的主服务）。 */
export async function composeNodes({ config, repos, log, env, channel }: ComposeContext, runtime: DutydeckRuntime, version: string,
  authorize: (request: FastifyRequest) => Promise<boolean>, server: () => FastifyInstance['server'],
  chatDeps: { groupManager: LarkGroupManager; usageLedger: UsageLedger; fetcher: typeof fetch; executionPolicy: Awaited<ReturnType<typeof composeAuth>>['legacyExecutionPolicy'] }) {
  const registry = await NodeRegistry.load(repos.config);
  const hub = new NodeHub(registry, log);
  const dispatches = await NodeDispatchQueue.load(repos.config, registry, hub, log);
  let installationId = await repos.config.get(INSTALLATION_KEY);
  if (!installationId) await repos.config.set(INSTALLATION_KEY, installationId = randomBytes(18).toString('base64url'));
  const link: NodeLink = new NodeLink({ file: nodeLinkFile(config.databaseUrl), installationId, log }, () => gate);
  const gate = new NodeGate({
    policy: () => link.policy(), linkId: () => link.id(), version, config: repos.config, sessions: runtime,
    localUrl: () => { const { address, port } = server().address() as AddressInfo; return localLoopbackUrl(address, port); },
    localToken: () => config.authEnabled ? getAuthToken(repos.config) : Promise.resolve(null)
  });
  const chat = await NodeChatTasks.load({ config: repos.config, registry, hub, dispatches, log, channel: channel.createNodeChatChannel({ repositories: repos, groups: chatDeps.groupManager,
    client: bot => channel.createLarkCardService(env, chatDeps.fetcher, bot), usage: chatDeps.usageLedger, executionPolicy: chatDeps.executionPolicy }) });
  return { registry, hub, dispatches, link, authorize, chat, ...(!existsSync(config.databaseUrl) ? {} : { databaseIdentity: databaseIdentity(config.databaseUrl, installationId) }), chatEnabled: env.DUTYDECK_DISABLE_LARK_LISTENER !== 'true' } satisfies NodeRouteOptions;
}
