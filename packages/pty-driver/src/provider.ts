import { createCliAdapter } from '@dutydeck/cli-adapters';
import { ClaudeLaunchSettings } from '@dutydeck/cli-adapters/claude-terminal';
import { RuntimeError, supportsNativeFork, supportsRemoteApproval, type DriverProvider, type PtyRetirementControl, type Session } from '@dutydeck/shared';
import { childProcessIdentity, observeProcess } from '@dutydeck/shared/execution';
import type { HerdrBackend } from '@dutydeck/session-backends';
import { createPtyCliDriver, type PtyCliDriverOptions } from './driver.js';
import { createDutydeckPersistentBackend } from './persistent-backend.js';
import { createPtyRetirementControl } from '@dutydeck/session-backends';

export interface PtyProviderOptions {
  herdrBackend(sessionId: string): HerdrBackend;
  claudeResumeSource(sessionId: string): PtyCliDriverOptions['claudeResumeSource'];
  /** Set when the session was imported from the user's own terminal. */
  importedSession?(sessionId: string): PtyCliDriverOptions['imported'];
  /** Session-fixed prompt blocks for a launch that can take a system prompt. */
  systemPrompt?(sessionId: string): ReturnType<NonNullable<PtyCliDriverOptions['systemPrompt']>>;
}

/** 服务退出时留给终端的附带材料，在没有驱动的情况下回收终端时一起删；终端还可能在跑就保留。 */
function discardMaterialWithTerminal(control: PtyRetirementControl): PtyRetirementControl {
  const discard = (session: Session) => {
    try { new ClaudeLaunchSettings(session.id).discardPromptContext(); } catch { /* best-effort: the material also expires by itself. */ }
  };
  return {
    ...control,
    async stop(session, snapshot, beforeKill) {
      const stopped = await control.stop(session, snapshot, beforeKill);
      if (await control.verify(session, stopped)) discard(session);
      return stopped;
    },
    captureAbsence: control.captureAbsence && (async session => {
      const absence = await control.captureAbsence!(session);
      if (absence !== undefined) discard(session);
      return absence;
    }),
  };
}

export function createPtyCliProvider(options?: PtyProviderOptions): DriverProvider {
  const processProbe = { identify: childProcessIdentity, observe: observeProcess };
  return {
    protocol: 'pty-cli',
    resourceProtocol: 'local',
    retirement: options && discardMaterialWithTerminal(createPtyRetirementControl(processProbe, session => options.herdrBackend(session.id))),
    capabilities(agent) {
      const adapterId = agent?.adapterId ?? agent?.id;
      const remoteApproval = !!agent && supportsRemoteApproval({ ...agent, protocol: 'pty-cli' });
      return { persistentTerminal: true, permissionPosture: true, nativeFork: !!agent && supportsNativeFork(agent), remoteApproval,
        launchSystemPrompt: Boolean(options?.systemPrompt && adapterId === 'claude-code'),
        operations: ['compact', 'checkpoint', 'canRecoverTurn', 'recover', 'isIdle', 'quiescence', 'hasBackgroundWork', 'backgroundWorkCleared',
          'confirmTranscriptSource', 'idleCpuProof', 'beginIdleCpuRetirement', 'prepareForIdleRetirement',
          'prepareForDaemonShutdown', 'drainExitedOutput', 'canDiscardUnacquiredStart', 'isDetachedForShutdown', 'processIds', 'isStopped',
          'subscribeTranscriptSource', 'createTerminalStream', 'persistentTerminalIdentity', 'attachTerminal', 'systemPromptOutdated',
          ...(adapterId === 'claude-code' ? ['steer'] as const : []),
          ...(remoteApproval ? ['requestPermission', 'resolvePermission', 'setPermissionMode'] as const : [])] };
    },
    create({ agent, session, context, onEvent, onExit, log, awaitingAnswer }) {
      if (!options) throw new RuntimeError('DRIVER_UNAVAILABLE', 'protocol 为 pty-cli 的 agent 需要注入 ptyDriverFactory（@dutydeck/pty-driver）', 503);
      return createPtyCliDriver({
        agent: { ...agent, env: { ...agent.env, dutydeck_session_id: session.id, dutydeck_terminal_backend: session.terminalBackend ?? 'tmux' } },
        adapter: createCliAdapter(agent.adapterId ?? agent.id),
        backend: session.terminalBackend === 'herdr' ? options.herdrBackend(session.id) : createDutydeckPersistentBackend(session.id, log),
        log, processProbe, onEvent, onExit, sessionId: session.id, awaitingAnswer,
        nativeForkSessionId: context.nativeForkSessionId, claudeResumeSource: options.claudeResumeSource(session.id),
        imported: options.importedSession?.(session.id),
        ...(options.systemPrompt ? { systemPrompt: () => options.systemPrompt!(session.id) } : {}),
      });
    },
  };
}
