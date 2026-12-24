import { verifyLarkRestart } from './lark-restart';
import { verifyRoleBoundary } from './lark-role-boundary';
import { test } from './lark-fixture';

test.describe('synthetic lark extended suite', () => {
  // Each scenario runs its own script, temp HOME and server, so the scenarios can run on separate workers.
  test.describe.configure({ mode: 'parallel' });

  for (const reactionOnly of [false, true]) {
    test(`lark crash recovery delivers one ${reactionOnly ? 'completion reaction' : 'result card'} for the accepted turn`, async ({}, info) => {
      await verifyLarkRestart(reactionOnly, info);
    });
  }

  test('role boundary: the hook blocks unlisted commands and a designated approver releases one operation', async ({}, info) => {
    await verifyRoleBoundary(info);
  });

  test('e2e-bot-settings: all settings persist and browser drafts save through both editors', async ({ runLarkScenario }) => {
    await runLarkScenario({ scriptName: 'e2e-bot-settings.mts' });
  });

  test('e2e-lark-management: group discovery, permissions, and topic persistence', async ({ runLarkScenario }) => {
    await runLarkScenario({
      scriptName: 'e2e-lark-management.mts',
    });
  });

  test('e2e-lark-app-creation: default one-click app creation flow', async ({ runLarkScenario }) => {
    await runLarkScenario({
      scriptName: 'e2e-lark-app-creation.mts',
    });
  });

  test('e2e-lark-app-creation: unconfirmed publication preserves the disabled bot', async ({ runLarkScenario }) => {
    await runLarkScenario({
      scriptName: 'e2e-lark-app-creation.mts',
      extraEnv: {
        DUTYDECK_E2E_PENDING_REVIEW: '1',
      },
    });
  });

  test('e2e-lark-detail-login: admin one-time link survives prefetch and opens the session page after confirmation', async ({ runLarkScenario }) => {
    await runLarkScenario({
      scriptName: 'e2e-lark-detail-login.mts',
    });
  });

  test('e2e-team-memory: the switch, a confirmed rule and a resolved conflict survive a reload', async ({ runLarkScenario }) => {
    await runLarkScenario({
      scriptName: 'e2e-team-memory.mts',
    });
  });
});
