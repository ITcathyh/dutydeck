import { expect, it } from 'vitest';
import { checkLarkBotAdmins } from './checks.js';

const raw = (patch: object = {}) => JSON.stringify([{ appId: 'cli_a', name: '示例机器人', listening: true, ...patch }]);
const owner = { 'lark.live-owner.cli_a': JSON.stringify({ channelBotId: 'bot_a' }) };

it('接入群管理但没有管理员时提示哪些功能用不了、怎么添加', () => {
  const check = checkLarkBotAdmins(raw(), owner, ['bot_other']);
  expect(check).toMatchObject({ id: 'lark.bot_admins', level: 'warn' });
  expect(check!.detail).toContain('示例机器人（cli_a）');
  for (const ability of ['打断和停止别人的任务', '记住工作区审批', '派活']) expect(check!.detail).toContain(ability);
  expect(check!.remedy).toContain('dutydeck settings bot admin add');
});

it.each([
  ['已有管理员', raw(), owner, ['bot_a']], ['没接入群管理', raw(), {}, []], ['没在监听', raw({ listening: false }), owner, []],
  ['旧数据库读不到角色', raw(), owner, undefined], ['没有机器人', undefined, owner, []], ['配置损坏', '{', owner, []], ['接入记录损坏', raw(), { 'lark.live-owner.cli_a': '{' }, []]
])('%s时不出这一项', (_name, bots, values, admins) => { expect(checkLarkBotAdmins(bots, values, admins)).toBeUndefined(); });
