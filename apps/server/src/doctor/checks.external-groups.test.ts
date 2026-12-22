import { expect, it } from 'vitest';
import { checkLarkExternalGroups } from './checks.js';

const at = '2026-12-01T00:00:00.000Z';
const raw = (patch: object = {}) => JSON.stringify([{ appId: 'cli_a', name: '示例机器人', listening: true, ...patch }]);
const facts = (value: object, chatId = 'oc_a', appId = 'cli_a') => ({ [`lark.chat-facts.${appId}.${chatId}`]: JSON.stringify({ observedAt: at, ...value }) });

it('有群读不到是不是外部群时提示，并说明影响和怎么处理', () => {
  const check = checkLarkExternalGroups(raw(), { ...facts({ unread: true }), ...facts({ name: '群' }, 'oc_b'), ...facts({ external: false }, 'oc_c'), ...facts({ p2p: true }, 'oc_d'), ...facts({ unread: true }, 'oc_e', 'cli_other') });
  expect(check).toMatchObject({ id: 'lark.external_groups', level: 'warn' });
  expect(check!.detail).toContain('示例机器人（cli_a）2 个群');
  expect(check!.remedy).toContain('获取群组信息');
});

it.each([
  ['都读得到', raw(), facts({ external: true })], ['没在监听', raw({ listening: false }), facts({ unread: true })],
  ['本来就允许外部群', raw({ externalGroupAccess: 'allow' }), facts({ unread: true })], ['没有机器人', undefined, facts({ unread: true })], ['配置损坏', '{', facts({ unread: true })]
])('%s时不出这一项', (_name, bots, values) => { expect(checkLarkExternalGroups(bots, values)).toBeUndefined(); });
