import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { getAuthToken } from '../auth/auth.js';
import { localLoopbackUrl } from '../daemon/local-api-url.js';
import { NodeDispatchQueue } from '../nodes/dispatches.js';
import { NodeGate } from '../nodes/gate.js';
import { NodeHub } from '../nodes/hub.js';
import { NodeLink } from '../nodes/link.js';
import { nodeLinkFile } from '../nodes/link-file.js';
import { NodeRegistry } from '../nodes/registry.js';
import type { NodeRouteOptions } from '../nodes/routes.js';
import type { ComposeContext } from './context.js';

const INSTALLATION_KEY = 'nodes.link.installation_id';

/** 同一份程序既能当主服务（接受机器连入），也能当远端机器（连到别的主服务）。 */
export async function composeNodes({ config, repos, log }: ComposeContext, runtime: DutydeckRuntime, version: string,
  authorize: (request: FastifyRequest) => Promise<boolean>, server: () => FastifyInstance['server']): Promise<NodeRouteOptions> {
  const registry = await NodeRegistry.load(repos.config);
  const hub = new NodeHub(registry, log);
  const dispatches = await NodeDispatchQueue.load(repos.config, registry, hub, log);
  let installationId = await repos.config.get(INSTALLATION_KEY);
  if (!installationId) await repos.config.set(INSTALLATION_KEY, installationId = randomBytes(18).toString('base64url'));
  const link: NodeLink = new NodeLink({ file: nodeLinkFile(config.databaseUrl), installationId, log }, () => gate);
  const gate = new NodeGate({
    policy: () => link.policy(), version, config: repos.config, sessions: runtime,
    localUrl: () => { const { address, port } = server().address() as AddressInfo; return localLoopbackUrl(address, port); },
    localToken: () => config.authEnabled ? getAuthToken(repos.config) : Promise.resolve(null)
  });
  return { registry, hub, dispatches, link, authorize };
}
