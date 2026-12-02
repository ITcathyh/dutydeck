import { dutydeckPtySessionName } from '@dutydeck/shared/execution';
import { createHash } from 'node:crypto';
import { canonicalExecutionJson, RuntimeError, type ExecutionBlocker, type ExecutionController, type LegacyRetirementReceipt } from '@dutydeck/shared';

export function fail(code: string, detail = code): never { throw new RuntimeError(code, detail, 409); }
export function workspaceBlocked(sessionId: string, blockers: ExecutionBlocker[]): never {
  const message = blockers.some(blocker => blocker.sessionId !== sessionId)
    ? 'Workspace is held by another session'
    : "This session's workspace needs recovery";
  throw new RuntimeError('WORKSPACE_RESOURCE_BLOCKED', message, 409, blockers);
}
export function parse<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  try { canonicalExecutionJson(value); return schema.parse(value); } catch { return fail('EXECUTION_INVALID_INPUT'); }
}
// JSON.parse output has no cycles/accessors. Strict schemas still validate every number and locator JSON.
export function parseStored<T>(schema: { parse(value: unknown): T }, value: unknown): T {
  try { return schema.parse(value); } catch { return fail('EXECUTION_INVALID_INPUT'); }
}
export function hash(value: string) { return createHash('sha256').update(value).digest('hex'); }
export function json(value: unknown) { return JSON.stringify(value); }
export function stable(value: unknown) { return canonicalExecutionJson(value); }
export function same(a: unknown, b: unknown) { return stable(a) === stable(b); }
export function rowJson<T>(row: unknown): T | undefined { return row ? JSON.parse((row as { json: string }).json) as T : undefined; }
export function noCredentials(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (/^(?:env|app_secret|appSecret|access_token|refresh_token|authorization|password|api_key|apiKey|token|cookie)$/i.test(key)) fail('EXECUTION_CREDENTIAL_PAYLOAD');
    noCredentials(nested);
  }
}

export const sameController = (a: ExecutionController, b: ExecutionController) => a.accessId === b.accessId && a.instanceId === b.instanceId && a.generation === b.generation;
export const legacyResourceId = (sessionId: string) => `legacy_resource_${hash(sessionId)}`;
export const receiptEvidenceValid = (receipt: LegacyRetirementReceipt, sessionId: string): boolean => {
  if (receipt.evidence.kind === 'pty_tmux_absent') {
    return receipt.protocol === 'pty-cli' && receipt.evidence.owner === `dutydeck:${sessionId}`
      && receipt.evidence.targetName === dutydeckPtySessionName(sessionId)
      && !(receipt.evidence.outcome === 'stopped_owned' && !receipt.evidence.targetId)
      && !(receipt.evidence.outcome === 'already_missing' && (receipt.evidence.targetId || receipt.evidence.paneProcesses.length));
  }
  return receipt.protocol === 'acp' && receipt.evidence.acpxRecordId === sessionId
    && receipt.evidence.recordPath.endsWith(`/sessions/${encodeURIComponent(sessionId)}.json`);
};
