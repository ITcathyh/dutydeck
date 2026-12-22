import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRuntimeStore } from 'acpx/runtime';
import { inferAcpInsightClient } from '@dutydeck/acp-client/transcript-source';
import { readCodexSessionUsage, readNativeTranscriptUsage, verifyTranscriptCheckpoint, realCwd, claudeProjectDirCandidates, claudeDataDir, codexHome, type NativeUsageSource } from '@dutydeck/pty-driver';
import { childEnvironment } from '@dutydeck/shared/child-environment';
import { contextUsage, isImportedSessionId, rateLimitWindow, taskExecutionSchemas, transcriptClientForAdapter, type AgentConfig, type RepositoryBundle, type Session, type SessionUsageSnapshot } from '@dutydeck/shared';

/** 会话的原生记录属于哪个客户端；认不出来返回空值。 */
export const usageClientOf = (session: Pick<Session, 'protocol'>, agent: AgentConfig) =>
  session.protocol === 'pty-cli' || !session.protocol && agent.protocol === 'pty-cli' ? transcriptClientForAdapter(agent.adapterId ?? agent.id) : inferAcpInsightClient(agent);

/** Recover measurements beyond the UI event window, with each quota window independent. */
export async function sessionUsageSnapshot(repos: RepositoryBundle, sessionId: string, serverEnv: NodeJS.ProcessEnv = process.env): Promise<SessionUsageSnapshot> {
  const snapshot: SessionUsageSnapshot = {};
  const events = await repos.events.listLatestUsage?.(sessionId) ?? [];
  for (const event of events) {
    const data = event.data as any;
    if (event.type !== 'status' || data?.state !== 'usage') continue;
    const context = contextUsage(data.used, data.size, event.timestamp);
    if (context && (!snapshot.context || Date.parse(context.observedAt) > Date.parse(snapshot.context.observedAt))) snapshot.context = context;
    for (const key of ['fiveHour', 'sevenDay'] as const) {
      const raw = data.rateLimits?.[key];
      const window = rateLimitWindow(raw?.usedPercent, raw?.resetsAt, raw?.observedAt ?? event.timestamp);
      if (window && (!snapshot.rateLimits?.[key] || Date.parse(window.observedAt) > Date.parse(snapshot.rateLimits[key]!.observedAt))) {
        snapshot.rateLimits ??= {}; snapshot.rateLimits[key] = window;
      }
    }
  }

  const session = await repos.sessions.get(sessionId);
  const agent = session ? await repos.agents.get(session.agentId) : undefined;
  if (!session || !agent) return snapshot;
  const client = usageClientOf(session, agent);
  if (client !== 'codex' && client !== 'claude') return snapshot;
  try {
    const env = childEnvironment(serverEnv, agent.env, ...(session.protocol === 'pty-cli' ? [{ stripClaude: true }] : []));
    const selected = repos.execution.getNativeContext(sessionId);
    let nativeId: string | undefined;
    if (selected) {
      const identity = taskExecutionSchemas.nativeIdentitySchema.parse(selected.resource.identity?.locator);
      if (realCwd(identity.cwd) !== realCwd(session.cwd) || identity.agent !== agent.id || selected.resource.purpose !== 'acp_native_context') return snapshot;
      nativeId = identity.agentSessionId ?? (client === 'codex' ? identity.backendSessionId : undefined);
    }
    const mainSources = repos.insight.listSources(sessionId).filter(source => source.client === client && typeof source.cwd === 'string' && realCwd(source.cwd) === realCwd(session.cwd) && source.nativeSessionId && source.streamIdentity?.kind === 'main');
    let candidates = mainSources;
    if (selected) candidates = mainSources.filter(source => nativeId && source.nativeSessionId === nativeId);
    else {
      const anchors = repos.execution.getResources(sessionId).filter(resource => resource.runId === session.runId && resource.stage === 'created' && (resource.kind === 'local_only' && resource.identity || resource.kind === 'operation' && ['lifecycle', 'strict-context-restore'].includes(resource.operationScope?.kind ?? '')));
      const anchor = anchors.at(-1);
      const driverId = anchor?.kind === 'local_only' ? anchor.resourceId : anchor?.driverInstanceId;
      const current = mainSources.filter(source => source.activeRunId === session.runId && source.proofKind === 'launch_observed' && (!driverId || source.driverInstanceId === driverId));
      if (driverId && !current.length) return snapshot;
      if (current.length) candidates = current;
    }
    const distinct = new Map(candidates.map(source => [JSON.stringify([source.dataRoot, source.nativeSessionId]), source]));
    // Multiple historical contexts cannot be promoted to a current context by recency.
    if (distinct.size > 1) return snapshot;
    const source = [...distinct.values()][0];
    let native: SessionUsageSnapshot | undefined;
    if (source) {
      const path = source.verifiedPath ?? (client === 'claude' ? claudeTranscriptPath(session.cwd, { CLAUDE_CONFIG_DIR: source.dataRoot }, source.nativeSessionId!) : undefined);
      native = await readNativeUsage(client, source.nativeSessionId!, { CODEX_HOME: source.dataRoot }, session.cwd,
        path ? { client, path, dataRoot: source.dataRoot, nativeSessionId: source.nativeSessionId!, cwd: session.cwd } : undefined);
    } else {
      if (!selected && ['acp', 'auto'].includes(session.protocol ?? agent.protocol ?? 'auto')) {
        const record = await createRuntimeStore({ stateDir: join(session.cwd, '.dutydeck', 'acpx') }).load(session.id);
        if (record?.cwd === session.cwd && record.name === session.id) nativeId = record.agentSessionId ?? (client === 'codex' ? record.acpSessionId : undefined);
      }
      if (nativeId) {
        const path = client === 'codex' ? undefined : claudeTranscriptPath(session.cwd, env, nativeId);
        native = await readNativeUsage(client, nativeId, env, session.cwd,
          path ? { client, path, dataRoot: claudeDataDir(env), nativeSessionId: nativeId, cwd: session.cwd } : undefined);
      } else if (!selected && session.protocol === 'pty-cli' && repos.execution.authority() === 'ledger_v1') {
        const dataRoot = client === 'claude' ? claudeDataDir(env) : codexHome(env);
        const paths = new Set(repos.execution.getSessionExecutions(sessionId).flatMap(execution => execution.attempts.flatMap(attempt => attempt.recoveryControllers.flatMap(recovered => recovered.evidence.kind === 'original_turn' && recovered.evidence.recovery?.transcript?.path ? [recovered.evidence.recovery.transcript.path] : []))));
        if (paths.size === 1) {
          const path = [...paths][0]!; const key = JSON.stringify([sessionId, session.runId, path, dataRoot]);
          let bound = checkpointSources.get(key);
          if (!bound) {
            const verified = verifyTranscriptCheckpoint(client, path, dataRoot, { sessionId, cwd: session.cwd });
            if (verified) {
              bound = { client, path: verified.verifiedPath, dataRoot, nativeSessionId: verified.nativeSessionId, cwd: session.cwd };
              checkpointSources.set(key, bound);
              if (checkpointSources.size > 32) checkpointSources.delete(checkpointSources.keys().next().value!);
            }
          }
          if (bound) native = await readNativeUsage(bound.client, bound.nativeSessionId, { CODEX_HOME: bound.dataRoot }, bound.cwd, bound);
        }
      }
    }
    // 导入的会话文件里含导入前的用量，累计值不能算到 Dutydeck 会话头上。
    if (native?.nativeTokens && !isImportedSessionId(sessionId)) snapshot.nativeTokens = native.nativeTokens;
    if (native?.context && (!snapshot.context || Date.parse(native.context.observedAt) > Date.parse(snapshot.context.observedAt))) snapshot.context = native.context;
    for (const key of ['fiveHour', 'sevenDay'] as const) {
      const window = native?.rateLimits?.[key];
      if (window && (!snapshot.rateLimits?.[key] || Date.parse(window.observedAt) > Date.parse(snapshot.rateLimits[key]!.observedAt))) {
        snapshot.rateLimits ??= {}; snapshot.rateLimits[key] = window;
      }
    }
  } catch { snapshot.error = '原生会话用量读取失败'; }
  return snapshot;
}
const checkpointSources = new Map<string, NativeUsageSource>();

/** A Claude session's transcript among the cwd's project dirs (current key, then
 *  the legacy untruncated one for long paths): the copy that exists, else the
 *  current key's path. Undefined when both exist — nothing here proves which is live. */
function claudeTranscriptPath(cwd: string, env: Record<string, string | undefined>, nativeId: string): string | undefined {
  const paths = claudeProjectDirCandidates(cwd, env).map(dir => join(dir, `${nativeId}.jsonl`));
  const present = paths.filter(path => existsSync(path));
  return present.length > 1 ? undefined : present[0] ?? paths[0];
}

/** codex 先读它自己的会话用量；读不到或不是 codex 时再读给定的原生 transcript（没给就不读）。 */
async function readNativeUsage(client: NativeUsageSource['client'], nativeSessionId: string, codexEnv: Parameters<typeof readCodexSessionUsage>[1], cwd: string, transcript?: NativeUsageSource) {
  const codex = client === 'codex' ? await readCodexSessionUsage(nativeSessionId, codexEnv, cwd) : undefined;
  return codex ?? (transcript ? await readNativeTranscriptUsage(transcript) : undefined);
}
