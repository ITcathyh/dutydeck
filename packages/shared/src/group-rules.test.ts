import { describe, expect, it } from 'vitest';
import { larkGroupOptionsSchema, larkGroupRulesSchema, matchesGroupName, updateLarkGroupOptionsSchema } from './group-rules.js';

describe('群名匹配', () => {
  it.each([
    ['值班-*', '值班-支付', true], ['值班-*', '值班-', true], ['值班-*', '支付值班-1', false],
    ['*值班*', '支付值班群', true], ['值班群', '值班群', true], ['值班群', '值班群 2', false],
    ['ONCALL-*', 'oncall-Pay', true], ['*-a-*-b', 'x-a-y-a-z-b', true], ['*-a-*-b', 'x-a-b', false],
    ['*', '任意群', true], ['a**b', 'ab', true], ['🚨*', '🚨告警', true]
  ])('%s 对 %s：%s', (pattern, name, expected) => { expect(matchesGroupName(pattern, name)).toBe(expected); });

  it('只有 * 是通配符，正则里的特殊字符按原字符比较', () => {
    expect(matchesGroupName('a.c', 'abc')).toBe(false);
    expect(matchesGroupName('(a|b)+', 'a')).toBe(false);
    expect(matchesGroupName('[值班]?', '[值班]?')).toBe(true);
  });

  it('很多个 * 的匹配式也不会回溯失控', () => {
    const started = performance.now();
    expect(matchesGroupName(`${'*a'.repeat(100)}b`, 'a'.repeat(5000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe('规则结构', () => {
  const rule = { id: 'duty', name: '值班', match: '值班-*' };
  it('缺省启用，去掉首尾空格', () => {
    expect(larkGroupRulesSchema.parse([{ ...rule, name: ' 值班 ', match: ' 值班-* ' }])).toEqual([{ ...rule, enabled: true }]);
  });
  it.each(['allowedUsers', 'highRiskAllowedUsers', 'accessOverride', 'permissionMode', 'roleChanges', 'externalAccess', 'defaultAgentId'])('不接受 %s：规则不能带名单、权限或外部群开关', key => {
    expect(larkGroupRulesSchema.safeParse([{ ...rule, [key]: [] }]).success).toBe(false);
  });
  it('不接受重复编号、正则形式的字段和越界的上限', () => {
    expect(larkGroupRulesSchema.safeParse([rule, rule]).success).toBe(false);
    expect(larkGroupRulesSchema.safeParse([{ ...rule, regex: '.*' }]).success).toBe(false);
    expect(larkGroupRulesSchema.safeParse([{ ...rule, maxProactivePerHour: 61 }]).success).toBe(false);
  });
  it('可以给出任务执行中同事的话怎么处理，只认两种取值', () => {
    expect(larkGroupRulesSchema.safeParse([{ ...rule, colleagueInput: 'adopt' }]).success).toBe(true);
    expect(larkGroupRulesSchema.safeParse([{ ...rule, colleagueInput: 'ask' }]).success).toBe(false);
  });
  it('开了场景包必须有负责人；关着的不用', () => {
    const scenarios = { alarm: { enabled: true, params: {} } };
    expect(larkGroupRulesSchema.safeParse([{ ...rule, scenarios }]).success).toBe(false);
    expect(larkGroupRulesSchema.safeParse([{ ...rule, scenarios, owner: { openId: 'ou_owner' } }]).success).toBe(true);
    expect(larkGroupRulesSchema.safeParse([{ ...rule, scenarios: { alarm: { enabled: false } } }]).success).toBe(true);
  });
});

it('单群设置只认已知的项和取值', () => {
  expect(larkGroupOptionsSchema.safeParse({ externalAccess: 'allow', ruleChoices: { participation: 'own', 'scenario:alarm': 'rule' } }).success).toBe(true);
  expect(larkGroupOptionsSchema.safeParse({ ruleChoices: { allowedUsers: 'rule' } }).success).toBe(false);
  expect(updateLarkGroupOptionsSchema.safeParse({}).success).toBe(false);
  expect(updateLarkGroupOptionsSchema.safeParse({ externalAccess: 'inherit' }).success).toBe(true);
  for (const colleagueInput of ['adopt', 'direct', 'inherit']) expect(updateLarkGroupOptionsSchema.safeParse({ colleagueInput }).success).toBe(true);
  expect(updateLarkGroupOptionsSchema.safeParse({ colleagueInput: 'ask' }).success).toBe(false);
  expect(larkGroupOptionsSchema.safeParse({ colleagueInput: 'inherit' }).success).toBe(false);
});
