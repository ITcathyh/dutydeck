import { describe, expect, it } from 'vitest';
import { collaborationSettingsSchema, type CollaborationSettings, type LarkGroupRule } from '@dutydeck/shared';
import { groupExternalStatus, type LarkChatFacts } from './group-facts.js';
import { applyGroupRule, colleagueInputStatus, conclusionSharing, matchGroupRule, teamMemoryStatus } from './group-rules.js';

const rule = (patch: Partial<LarkGroupRule> = {}): LarkGroupRule => ({ id: 'duty', name: '值班', match: '值班-*', enabled: true, ...patch });
const facts = (patch: Partial<LarkChatFacts> = {}): LarkChatFacts => ({ name: '值班-支付', external: false, observedAt: '2026-12-01T00:00:00.000Z', ...patch });
const raw = (patch: Partial<CollaborationSettings> = {}) => collaborationSettingsSchema.parse({
  scope: { appId: 'cli_test', chatId: 'oc_test' }, revision: 1, participation: 'off', inheritParticipation: true, updatedAt: '2026-12-01T00:00:00.000Z', ...patch });
const sources = (applied: ReturnType<typeof applyGroupRule>) => Object.fromEntries(applied.fields.map(item => [item.field, item.source]));

describe('命中哪条规则', () => {
  it('按顺序取第一条启用且匹配的', () => {
    const rules = [rule({ id: 'off', enabled: false }), rule({ id: 'other', match: '项目-*' }), rule({ id: 'first' }), rule({ id: 'second', match: '*' })];
    expect(matchGroupRule({ groupRules: rules }, facts()).rule?.id).toBe('first');
    expect(matchGroupRule({ groupRules: rules }, facts({ name: '闲聊' })).rule?.id).toBe('second');
  });
  it.each([
    ['外部群', facts({ external: true }), '外部群不套用'], ['没确认是不是外部群', facts({ external: undefined }), '还没确认'],
    ['从没读到过', undefined, '还没确认'], ['不知道名字', facts({ name: undefined }), '名字'], ['不匹配', facts({ name: '闲聊' }), '没有命中']
  ])('%s：不套规则并说明原因', (_name, known, reason) => {
    const match = matchGroupRule({ groupRules: [rule()] }, known);
    expect(match.rule).toBeUndefined();
    expect(match.reason).toContain(reason);
  });
});

describe('逐项取值：本群自己设的 > 规则 > 机器人默认', () => {
  const full = rule({ participation: 'topic', instructions: '规则指令', maxProactivePerHour: 1, maxDecisionsPerHour: 2, shareConclusions: 'allow' });
  it('本群都没设过时全部来自规则', () => {
    const applied = applyGroupRule(raw(), full, {}, false);
    expect(applied.settings).toMatchObject({ instructions: '规则指令', maxProactivePerHour: 1, maxDecisionsPerHour: 2, policyVersion: expect.stringMatching(/^rule-/) });
    expect(applied.mentionPolicy).toBe('topic');
    expect(new Set(Object.values(sources(applied)))).toEqual(new Set(['rule']));
  });
  it('本群设过的那一项用本群的，其余仍来自规则', () => {
    const applied = applyGroupRule(raw({ instructions: '本群指令', policyVersion: 'revision-2' }), full, {}, false);
    expect(applied.settings).toMatchObject({ instructions: '本群指令', policyVersion: 'revision-2', maxProactivePerHour: 1 });
    expect(sources(applied)).toEqual({ participation: 'rule', instructions: 'group', maxProactivePerHour: 'rule', maxDecisionsPerHour: 'rule', shareConclusions: 'rule' });
  });
  it('唤醒方式和参与模式本群设过任意一个，接话方式就算本群自己的，不拼两半', () => {
    for (const [settings, overridden] of [[raw(), true], [raw({ inheritParticipation: false, participation: 'selective' }), false]] as const) {
      const applied = applyGroupRule(settings, full, {}, overridden);
      expect(applied.mentionPolicy).toBeUndefined();
      expect(applied.settings.participation).toBe(settings.participation);
      expect(sources(applied).participation).toBe('group');
    }
  });
  it('可以指定某一项不用规则，或忽略本群的值跟随规则', () => {
    const own = applyGroupRule(raw(), full, { ruleChoices: { instructions: 'own', maxProactivePerHour: 'own' } }, false);
    expect(own.settings).toMatchObject({ instructions: '', maxProactivePerHour: raw().maxProactivePerHour, maxDecisionsPerHour: 2 });
    expect(sources(own)).toMatchObject({ instructions: 'bot', maxProactivePerHour: 'bot' });
    const follow = applyGroupRule(raw({ instructions: '本群指令' }), full, { ruleChoices: { instructions: 'rule' } }, false);
    expect(follow.settings.instructions).toBe('规则指令');
  });
  it.each([
    ['都没设过', {}, undefined, {}, 'direct', undefined], ['机器人开了', { colleagueInput: 'adopt' }, undefined, {}, 'adopt', undefined],
    ['规则给出', {}, 'adopt', {}, 'adopt', 'rule'], ['规则关掉机器人开的', { colleagueInput: 'adopt' }, 'direct', {}, 'direct', 'rule'],
    ['本群单独设置优先', {}, 'adopt', { colleagueInput: 'direct' }, 'direct', 'group'], ['指定跟随规则', {}, 'adopt', { colleagueInput: 'direct', ruleChoices: { colleagueInput: 'rule' } }, 'adopt', 'rule'],
    ['指定不用规则', {}, 'adopt', { ruleChoices: { colleagueInput: 'own' } }, 'direct', 'bot']
  ] as const)('任务执行中同事的话：%s', (_name, bot, given, options, effective, source) => {
    const matched = given && rule({ colleagueInput: given });
    expect(colleagueInputStatus(bot, matched, options).effective).toBe(effective);
    const applied = applyGroupRule(raw(), matched, options, false);
    expect(applied.colleagueInput ?? ('colleagueInput' in bot ? bot.colleagueInput : undefined) ?? 'direct').toBe(effective);
    expect(sources(applied).colleagueInput).toBe(source);
  });
  it('规则没给的项和没命中规则时原样返回', () => {
    expect(applyGroupRule(raw(), rule(), {}, false).settings).toEqual(raw());
    expect(applyGroupRule(raw(), undefined, { ruleChoices: { instructions: 'rule' } }, false).settings).toEqual(raw());
  });
});

describe('团队记忆在本群开没开', () => {
  const on = rule({ teamMemory: 'on' }), off = rule({ teamMemory: 'off' }), bot = { teamMemoryEnabled: true };
  it.each([
    ['机器人没开', {}, undefined, {}, facts(), false, 'bot'],
    ['机器人开了，群里什么都不用设', bot, undefined, {}, facts(), true, 'bot'],
    ['规则关掉一批群', bot, off, {}, facts(), false, 'rule'],
    ['规则单独打开一批群', {}, on, {}, facts(), true, 'rule'],
    ['本群自己设的优先于规则', bot, off, { teamMemory: 'on' as const }, facts(), true, 'group'],
    ['本群关掉优先于规则和机器人', bot, on, { teamMemory: 'off' as const }, facts(), false, 'group'],
    ['选了总是用规则', bot, off, { teamMemory: 'on' as const, ruleChoices: { teamMemory: 'rule' as const } }, facts(), false, 'rule'],
    ['外部群怎么设都不开', bot, on, { teamMemory: 'on' as const }, facts({ external: true }), false, 'group'],
    ['没确认内外部的不算开', bot, undefined, {}, facts({ external: undefined }), false, 'bot'],
    ['私聊不算', bot, undefined, {}, facts({ p2p: true }), false, 'bot']
  ])('%s', (_name, config, matched, options, known, expected, source) => {
    expect(teamMemoryStatus(config, matched, options, known)).toMatchObject({ on: expected, source });
  });
});

describe('其他群能看到本群的什么', () => {
  const allow = rule({ shareConclusions: 'allow' }), deny = rule({ shareConclusions: 'deny' });
  it.each([
    ['都没设：不共享', undefined, {}, facts(), false, 'bot'],
    ['规则打开', allow, {}, facts(), true, 'rule'],
    ['本群关闭优先于规则', allow, { shareConclusions: 'deny' as const }, facts(), false, 'group'],
    ['本群打开优先于规则', deny, { shareConclusions: 'allow' as const }, facts(), true, 'group'],
    ['本群设过但选了总是用规则', deny, { shareConclusions: 'allow' as const, ruleChoices: { shareConclusions: 'rule' as const } }, facts(), false, 'rule'],
    ['选了不用规则又没单独设', allow, { ruleChoices: { shareConclusions: 'own' as const } }, facts(), false, 'bot'],
    ['外部群打开了也不共享', allow, { shareConclusions: 'allow' as const }, facts({ external: true }), false, 'group'],
    ['没确认内外部时不共享', undefined, { shareConclusions: 'allow' as const }, facts({ external: undefined }), false, 'group'],
    ['没读到过时不共享', undefined, { shareConclusions: 'allow' as const }, undefined, false, 'group']
  ])('%s', (_name, matched, options, known, shared, source) => {
    // 旧值 allow 只共享结论，不带近期消息。
    expect(conclusionSharing(matched, options, known)).toMatchObject({ shared, messages: false, source });
  });
  it.each([
    ['规则给出', rule({ shareConclusions: 'messages' }), {}, facts(), true, true],
    ['本群单独打开', undefined, { shareConclusions: 'messages' as const }, facts(), true, true],
    ['本群收紧到只共享结论', rule({ shareConclusions: 'messages' }), { shareConclusions: 'allow' as const }, facts(), true, false],
    ['外部群', undefined, { shareConclusions: 'messages' as const }, facts({ external: true }), false, false],
    ['没确认内外部', undefined, { shareConclusions: 'messages' as const }, facts({ external: undefined }), false, false]
  ])('结论和近期消息都共享：%s', (_name, matched, options, known, shared, messages) => {
    expect(conclusionSharing(matched, options, known)).toMatchObject({ shared, messages });
  });
});

describe('外部群要不要响应', () => {
  it.each([
    [{}, facts({ external: true }), {}, 'external', true],
    [{ externalGroupAccess: 'allow' as const }, facts({ external: true }), {}, 'external', false],
    [{}, facts({ external: true }), { externalAccess: 'allow' as const }, 'external', false],
    [{ externalGroupAccess: 'allow' as const }, facts({ external: true }), { externalAccess: 'deny' as const }, 'external', true],
    [{}, facts(), { externalAccess: 'deny' as const }, 'internal', false],
    [{}, facts({ external: undefined }), {}, 'unknown', false],
    [{}, undefined, {}, 'unknown', false],
    [{}, { p2p: true as const, observedAt: '2026-12-01T00:00:00.000Z' }, {}, 'internal', false]
  ])('机器人 %j、事实 %j、单群 %j：%s，拒绝=%s', (config, known, options, state, denied) => {
    expect(groupExternalStatus(config, known, options)).toMatchObject({ state, denied });
  });
});
