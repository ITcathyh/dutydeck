// 群名规则里的场景包：谁负责、负责人确认了没有、怎么并进一个群的分工。
//
// 场景任务会以负责人的名义自动发起，和在单个群里开场景包一样要本人点确认。确认存成一条记录，
// 记下当时的匹配式、负责人、场景和参数的摘要：任何一项变了摘要就对不上，场景停用，机器人重新发卡。
// 参与强度、群指令和两个上限不需要确认，见 bots/group-rules.ts。

import {
  RuntimeError, errorMessage, groupRuleStartsScenarios, resolveScenarioParams, scenarioMajorVersion, scenarioSourceBots, serialByKey,
  type CollaborationDuty, type CollaborationScope, type ConfigRepository, type GroupRuleField, type GroupRuleFieldStatus, type GroupRuleOverview,
  type GroupRulesOverview, type GroupRuleStatus, type LarkGroupOptions, type LarkGroupRule, type StoredLarkConfig
} from '@dutydeck/shared';
import { larkHumanTaskAllowed, readLarkConfig } from '../../bots/config.js';
import { plainRuleText, ruleFieldStatus } from '../../bots/group-rules.js';
import { jsonSha256 } from '../../platform/hash.js';
import type { ScenarioRegistry } from '../../plugins/scenario-registry.js';
import type { LarkConfirmCards } from '../cards/confirm-cards.js';
import { scenarioSummary } from '../scenarios/template.js';
import type { LarkGroupManager } from './management.js';

export const GROUP_RULE_CONFIRM_KIND = 'group_rule';
const emailCacheMs = 5 * 60_000;
/** 确认卡的有效期，和 LarkConfirmCards 的缺省值一致。 */
const confirmTtlMs = 24 * 3_600_000;

interface RuleConfirmation {
  /** 负责人确认过的内容摘要，和确认时各个包的版本。 */
  confirmed?: { digest: string; at: string; packVersions: Record<string, string> };
  /** 最近一次发卡。 */
  request?: { digest: string; at: string; error?: string };
}

export interface GroupRuleScenariosOptions {
  config: ConfigRepository;
  groups: LarkGroupManager;
  registry?: ScenarioRegistry;
  readEmails(config: StoredLarkConfig, openId: string): Promise<string[]>;
  now?: () => Date;
  log?: { warn(details: unknown, message: string): void };
}

const confirmationKey = (appId: string, ruleId: string) => `lark.group-rule-confirm.${appId}.${ruleId}`;
const enabledScenarios = (rule: LarkGroupRule) => Object.entries(rule.scenarios ?? {}).filter(([, item]) => item.enabled).sort(([a], [b]) => a < b ? -1 : 1);

export class LarkGroupRuleScenarios {
  /** 由群参与建好确认卡后接上；没接上时不能发卡。 */
  private cards?: LarkConfirmCards;
  private readonly sending = new Map<string, Promise<unknown>>();
  private readonly emails = new Map<string, { emails: string[]; at: number }>();

  constructor(private readonly options: GroupRuleScenariosOptions) {}
  private now() { return this.options.now?.() ?? new Date(); }

  /** 需要负责人确认的内容。换了包的大版本也要重新确认，和单个群里的场景绑定一致。 */
  private digest(rule: LarkGroupRule): string {
    return jsonSha256([rule.match.toLowerCase(), rule.owner?.openId ?? '', enabledScenarios(rule).map(([id, item]) => {
      const version = this.options.registry?.get(id)?.pack.version;
      return [id, item.params, version ? scenarioMajorVersion(version) : null];
    })]);
  }
  private async record(appId: string, ruleId: string): Promise<{ raw?: string; value: RuleConfirmation }> {
    const raw = await this.options.config.get(confirmationKey(appId, ruleId));
    try { return { ...(raw ? { raw } : {}), value: raw ? JSON.parse(raw) as RuleConfirmation : {} }; } catch { return { ...(raw ? { raw } : {}), value: {} }; }
  }
  private async updateRecord(appId: string, ruleId: string, change: (current: RuleConfirmation) => RuleConfirmation) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { raw, value } = await this.record(appId, ruleId);
      const next = JSON.stringify(change(value));
      if (!this.options.config.compareAndSet) return this.options.config.set(confirmationKey(appId, ruleId), next);
      if (await this.options.config.compareAndSet(confirmationKey(appId, ruleId), raw, next)) return;
    }
    throw new RuntimeError('LARK_GROUP_RULE_CONFLICT', '规则的确认状态正在变化，请稍后重试。', 409);
  }

  /** 负责人现在还能不能使用这个机器人。只有邮箱名单时要查通讯录，查不到按不能处理。 */
  private async ownerAllowed(config: StoredLarkConfig, openId: string): Promise<boolean> {
    if (config.allowedUsers.length || !config.allowedEmails.length) return larkHumanTaskAllowed(config, openId, []);
    const key = `${config.appId}:${openId}`;
    let cached = this.emails.get(key);
    if (!cached || cached.at < this.now().getTime() - emailCacheMs) {
      try { cached = { emails: await this.options.readEmails(config, openId), at: this.now().getTime() }; }
      catch (error) {
        this.options.log?.warn({ error, appId: config.appId }, '读取群名规则负责人的邮箱失败，规则里的场景暂不生效');
        return false;
      }
      this.emails.set(key, cached);
      if (this.emails.size > 200) this.emails.delete(this.emails.keys().next().value!);
    }
    return larkHumanTaskAllowed(config, openId, cached.emails);
  }

  private async confirmation(config: StoredLarkConfig, rule: LarkGroupRule): Promise<GroupRuleOverview['confirmation'] & { packVersions?: Record<string, string> }> {
    if (!groupRuleStartsScenarios(rule)) return { state: 'not_required', message: '保存后立即生效，不需要确认。' };
    const owner = rule.owner!;
    const name = owner.name || owner.openId;
    if (!await this.ownerAllowed(config, owner.openId)) {
      return { state: 'owner_lost', message: `负责人「${name}」已不能使用这个机器人，或暂时查不到权限，规则里的场景包已停用。请换一位负责人，或把对方加回成员名单。` };
    }
    const { value } = await this.record(config.appId, rule.id);
    const digest = this.digest(rule);
    if (value.confirmed?.digest === digest) return { state: 'confirmed', message: `负责人「${name}」已确认，场景包已生效。`, confirmedAt: value.confirmed.at, packVersions: value.confirmed.packVersions };
    if (value.request?.digest === digest && value.request.error) return { state: 'send_failed', message: `给负责人「${name}」的确认卡没发出去：${value.request.error}。场景包还没生效，请处理后重发。` };
    if (value.request?.digest === digest && Date.parse(value.request.at) < this.now().getTime() - confirmTtlMs) return { state: 'waiting', message: `发给负责人「${name}」的确认卡已过期，对方没有确认，场景包还没生效。请重发确认卡。` };
    return { state: 'waiting', message: `等负责人「${name}」在飞书私聊里点确认，确认前规则里的场景包不生效。` };
  }

  /**
   * 把规则里的场景包并进一个群的分工。本群自己有绑定（开着或关着）的包用本群的，除非那一项选了跟随规则。
   * 并进来的绑定带 rule 标记，只在读取时出现，不写回这个群。
   */
  async duty(stored: CollaborationDuty, readOnly = false): Promise<CollaborationDuty> {
    const config = await readLarkConfig(this.options.config, stored.scope.appId, { readOnly });
    if (!config?.groupRules?.some(rule => rule.enabled && rule.scenarios)) return stored;
    const { rule, options } = await this.options.groups.groupRule(config, stored.scope.chatId);
    if (!rule?.scenarios) return stored;
    const confirmation = await this.confirmation(config, rule);
    if (confirmation.state !== 'confirmed') return stored;
    const scenarios = { ...stored.scenarios };
    for (const [id, item] of enabledScenarios(rule)) {
      if (ruleFieldStatus(`scenario:${id}`, true, Boolean(stored.scenarios?.[id]), options).source !== 'rule') continue;
      scenarios[id] = { enabled: true, params: item.params, requesterId: rule.owner!.openId, packVersion: confirmation.packVersions?.[id] ?? '0.0.0', rule: { id: rule.id, name: rule.name } };
    }
    return { ...stored, ...(Object.keys(scenarios).length ? { scenarios } : {}) };
  }

  private packs(config: Pick<StoredLarkConfig, 'appId' | 'workspace'>) {
    return (this.options.registry?.forScope({ botAppId: config.appId, ...(config.workspace ? { cwd: config.workspace } : {}) }) ?? []).map(entry => entry.pack);
  }

  /** 保存前校验规则里的场景包：包存在、参数合法、来源不是本机器人自己。 */
  validate(config: Pick<StoredLarkConfig, 'appId' | 'workspace'>, rules: readonly LarkGroupRule[]) {
    for (const rule of rules) for (const [id, item] of enabledScenarios(rule)) {
      const fail = (message: string): never => { throw new RuntimeError('LARK_GROUP_RULE_INVALID', `规则「${rule.name}」：${message}`, 400); };
      const pack = this.packs(config).find(entry => entry.id === id) ?? fail(`没有可用的场景包 ${id}。`);
      const { params, issues } = resolveScenarioParams(pack, undefined, item.params);
      if (issues.length) fail(`${pack.title}的设置不对：${issues.join('；')}`);
      if (scenarioSourceBots(pack, { params }).some(source => source.appId === config.appId)) fail(`${pack.title}的来源不能是本机器人自己。`);
    }
  }

  attachCards(cards: LarkConfirmCards) {
    this.cards = cards;
    cards.register(GROUP_RULE_CONFIRM_KIND, {
      requesterOnly: true, expiredHint: '需要的话请管理员在机器人设置的群名规则里重发确认卡。',
      authorize: async (record, operator) => {
        const config = await readLarkConfig(this.options.config, record.scope.appId);
        return config && await this.ownerAllowed(config, operator) ? true : '你现在不能使用这个机器人，无法确认。';
      },
      apply: async (record, operator) => {
        const config = await readLarkConfig(this.options.config, record.scope.appId);
        const rule = config?.groupRules?.find(item => item.id === record.payload.ruleId);
        if (!config || !rule || rule.owner?.openId !== operator || this.digest(rule) !== record.payload.digest) {
          throw new RuntimeError('LARK_GROUP_RULE_CHANGED', '发卡之后规则已经改过，请以最新的确认卡为准。', 409);
        }
        const packVersions = Object.fromEntries(enabledScenarios(rule).flatMap(([id]) => {
          const version = this.options.registry?.get(id)?.pack.version;
          return version ? [[id, version]] : [];
        }));
        const digest = this.digest(rule);
        await this.updateRecord(config.appId, rule.id, current => ({ ...current, confirmed: { digest, at: this.now().toISOString(), packVersions } }));
        return `已确认。群名符合「${rule.match}」的内部群从现在起按这条规则运行场景包，任务以你的名义发起。`;
      }
    });
  }

  /** 给还没确认的规则发卡。同一份内容只自动发一次；上次没发出去的会再试。机器人开始监听和每次保存配置后调用。 */
  requestConfirmations(appId: string): Promise<void> {
    return serialByKey(this.sending, appId, async () => {
      const config = await readLarkConfig(this.options.config, appId);
      if (!config?.listening) return;
      for (const rule of config.groupRules ?? []) {
        const { state } = await this.confirmation(config, rule);
        if (!rule.enabled || state !== 'waiting' && state !== 'send_failed') continue;
        const { request } = (await this.record(appId, rule.id)).value;
        if (request?.digest === this.digest(rule) && !request.error) continue;
        await this.send(config, rule);
      }
    });
  }

  /** 管理员点「重发确认卡」。 */
  resend(appId: string, ruleId: string): Promise<GroupRuleOverview['confirmation']> {
    return serialByKey(this.sending, appId, async () => {
      const config = await readLarkConfig(this.options.config, appId);
      const rule = config?.groupRules?.find(item => item.id === ruleId);
      if (!config || !rule) throw new RuntimeError('LARK_GROUP_RULE_NOT_FOUND', '没有这条群名规则，请刷新后重试。', 404);
      const current = await this.confirmation(config, rule);
      if (current.state !== 'waiting' && current.state !== 'send_failed') throw new RuntimeError('LARK_GROUP_RULE_CONFIRM_UNNEEDED', current.message, 409);
      if (!rule.enabled) throw new RuntimeError('LARK_GROUP_RULE_DISABLED', '规则已停用，启用后再发确认卡。', 409);
      if (!config.listening) throw new RuntimeError('LARK_LISTENER_REQUIRED', '机器人没有在监听飞书消息，确认卡发出去也点不了。请先开启监听。', 409);
      await this.send(config, rule);
      const { packVersions: _versions, ...confirmation } = await this.confirmation(config, rule);
      return confirmation;
    });
  }

  private async send(config: StoredLarkConfig, rule: LarkGroupRule) {
    const digest = this.digest(rule), at = this.now().toISOString(), owner = rule.owner!;
    let error: string | undefined;
    try {
      if (!this.cards) throw new Error('当前服务不能发送确认卡');
      const preview = await this.options.groups.previewRule(config.appId, rule.match);
      const packs = enabledScenarios(rule).map(([id, item]) => {
        const pack = this.options.registry?.get(id)?.pack;
        return `- **${pack?.title ?? id}**${pack ? `：${scenarioSummary(pack, resolveScenarioParams(pack, undefined, item.params).params)}` : ''}`;
      });
      const sent = await this.cards.request({
        // 规则不属于某一个群，确认单记在负责人名下。
        kind: GROUP_RULE_CONFIRM_KIND, scope: { appId: config.appId, chatId: `direct:${owner.openId}` }, requesterId: owner.openId, directTo: owner.openId, replyTo: { messageId: '' },
        dedupeKey: `${rule.id}:${digest}:${at}`, title: '确认群名规则里的场景包', confirmLabel: '确认由我负责',
        summary: [`管理员把你设为群名规则「${plainRuleText(rule.name)}」的负责人。确认后，群名符合「${plainRuleText(rule.match)}」的内部群（现在有 ${preview.count} 个，以后新建或改名符合的也算）会自动运行：`,
          packs.join('\n'), '这些场景包起的任务会**以你的名义**执行，只在你本人也在的群里起。匹配范围、场景或参数改动后会重新请你确认。'].join('\n\n'),
        payload: { ruleId: rule.id, digest }
      });
      if (!sent?.cardMessageId) throw new Error('飞书没有接收这张卡，请确认负责人在机器人的可用范围内');
    } catch (cause) { error = errorMessage(cause).slice(0, 300); }
    await this.updateRecord(config.appId, rule.id, current => ({ ...current, request: { digest, at, ...(error ? { error } : {}) } }));
  }

  /** 机器人设置页的规则列表：每条的确认进度、此刻管着哪些群，以及能选的场景包。 */
  async overview(appId: string): Promise<GroupRulesOverview> {
    const config = await readLarkConfig(this.options.config, appId, { readOnly: true });
    if (!config) throw new RuntimeError('LARK_BOT_NOT_FOUND', '此机器人已被删除。', 404);
    const groups = await this.options.groups.ruleGroups(config);
    const rules = await Promise.all((config.groupRules ?? []).map(async rule => {
      const { packVersions: _versions, ...confirmation } = await this.confirmation(config, rule);
      const matched = (groups.get(rule.id) ?? []).map(item => item.name).sort((a, b) => a.localeCompare(b));
      return { id: rule.id, confirmation, matched: { count: matched.length, names: matched.slice(0, 20) } };
    }));
    return { rules, scenarios: this.packs(config).map(({ id, title, description, params }) => ({ id, title, description, params })) };
  }

  /** 一个群的规则说明：命中哪条、每一项取自哪里。stored 是本群自己保存的分工。机器人没有规则时返回 undefined。 */
  async status(scope: CollaborationScope, stored: CollaborationDuty): Promise<GroupRuleStatus | undefined> {
    const config = await readLarkConfig(this.options.config, scope.appId, { readOnly: true });
    if (!config?.groupRules?.length) return undefined;
    const { rule, reason, chatName, fields, options } = await this.options.groups.groupRule(config, scope.chatId);
    const confirmation = rule && groupRuleStartsScenarios(rule) ? await this.confirmation(config, rule) : undefined;
    return { ...(chatName ? { chatName } : {}), ...(rule ? { rule: { id: rule.id, name: rule.name } } : { reason }),
      fields: [...fields, ...rule ? this.scenarioFields(rule, stored, options, confirmation?.state === 'confirmed' ? undefined : confirmation?.message) : []] };
  }
  private scenarioFields(rule: LarkGroupRule, stored: CollaborationDuty, options: LarkGroupOptions, note: string | undefined): GroupRuleFieldStatus[] {
    return enabledScenarios(rule).map(([id]) => {
      const status = ruleFieldStatus(`scenario:${id}` satisfies GroupRuleField, true, Boolean(stored.scenarios?.[id]), options);
      return { ...status, ...(note && status.source === 'rule' ? { note } : {}) };
    });
  }
}
