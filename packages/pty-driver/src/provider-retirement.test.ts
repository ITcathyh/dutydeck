import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ClaudeLaunchSettings } from '@dutydeck/cli-adapters/claude-terminal';
import type { PtyRetirementControl, Session } from '@dutydeck/shared';

const control = vi.hoisted(() => ({ capture: vi.fn(), stop: vi.fn(), verify: vi.fn(), captureAbsence: vi.fn() }));
vi.mock('@dutydeck/session-backends', async importOriginal => ({ ...await importOriginal<object>(), createPtyRetirementControl: () => control }));
const { createPtyCliProvider } = await import('./provider.js');

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0)) run(); });
function left() {
  const session = { id: `ses_${randomUUID()}`, protocol: 'pty-cli' } as Session;
  const settings = new ClaudeLaunchSettings(session.id);
  cleanup.push(() => settings.cleanup());
  const staged = settings.stagePromptContext('继续', ['材料'])!;
  staged.submitted('turn-1');
  const retirement = createPtyCliProvider({ herdrBackend: vi.fn(), claudeResumeSource: () => undefined } as never).retirement as PtyRetirementControl;
  return { session, settings, staged, retirement };
}

it('removes message material when a terminal without a driver is proven gone', async () => {
  const stopped = left();
  control.stop.mockResolvedValue('snapshot'); control.verify.mockResolvedValue(true);
  expect(await stopped.retirement.stop(stopped.session, 'snapshot')).toBe('snapshot');
  expect([stopped.staged.intact(), stopped.settings.submittedPromptContext()]).toEqual([false, undefined]);

  const absent = left();
  control.captureAbsence.mockResolvedValue({ absent: true });
  expect(await absent.retirement.captureAbsence!(absent.session)).toEqual({ absent: true });
  expect(absent.staged.intact()).toBe(false);
});

it('keeps the material while the terminal may still be running', async () => {
  const { session, staged, retirement } = left();
  control.stop.mockResolvedValue('snapshot'); control.verify.mockResolvedValue(false); control.captureAbsence.mockResolvedValue(undefined);
  await retirement.stop(session, 'snapshot'); await retirement.captureAbsence!(session);
  expect(staged.intact()).toBe(true);
});
