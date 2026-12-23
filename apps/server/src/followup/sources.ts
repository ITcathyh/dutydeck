// 待办来源：没接外部系统时用本群的「跟进事项」，其余来自插件。读取在这里核对格式和时限；
// 外部系统的写入只经凭据服务执行，这里不直接写。
import { localFollowupSource, RuntimeError, type CollaborationFollowup, type CollaborationRepository, type CollaborationScope, type CredentialRequester, type FollowupChange, type FollowupItem, type FollowupSourceOption, type PluginBinding, type PluginBindingContext } from '@dutydeck/shared';
import { jsonSha256 } from '../platform/hash.js';
import type { PluginHost } from '../plugins/host.js';
import type { RegisteredFollowupProvider } from '../plugins/followup-providers.js';
import type { PluginCredentialService } from '../plugins/credential-service.js';
import { callWithDeadline } from '../plugins/scenario-providers.js';
import { scopeApplies } from '../plugins/scope.js';
import { localDate, parseSourceData, parseSourceItem, type FollowupSourceData } from './checks.js';

export interface FollowupWriter {
  /** 点按钮的人，来自卡片回调。 */
  operator: CredentialRequester & { name?: string };
  /** 按钮所在的聊天；身份规则里限定的群按它核对。 */
  origin: { chatId: string; chatType: 'group' | 'p2p' };
  /** 审计里标识这一次点击。 */
  reference: string;
  /** 拿到凭据之后、真正执行之前再核对一次巡检仍然有效。 */
  assertCurrent(): Promise<void>;
}
/** 确定没有写成时抛 RuntimeError；结果未知时抛 FollowupUnknownResult。warning 说明写成了但哪些内容没写上。 */
export interface FollowupWriteResult { id?: string; url?: string; warning?: string }
/** message 直接给点按钮的人看。 */
export class FollowupUnknownResult extends Error {}
export const unknownResult = '写入结果未知，请先到原系统核对，不要重复操作。';
export interface FollowupSource {
  option: FollowupSourceOption;
  /** 读写的是哪份数据：绑定编号加上影响读写的配置。配置有误、算不出来时没有。 */
  target?: string;
  recordsRequester: boolean;
  /** 标题写进来源之后的样子，比较是不是同一件事时用。 */
  storedTitle?(title: string): string;
  /** 不用读来源就能发现的配置问题在这里抛出。personal 是这一次写入要用点按钮的人自己的授权：没授权时先私信本人，授权后要再点一次。 */
  check?(change: FollowupChange): Promise<{ personal: boolean }>;
  read(now: number, window: { signalDays: number; closedDays: number }): Promise<FollowupSourceData>;
  get(id: string, now: number): Promise<FollowupItem | undefined>;
  write(change: FollowupChange, writer: FollowupWriter): Promise<FollowupWriteResult>;
}
export interface FollowupSourcesOptions {
  host?: Pick<PluginHost, 'followupProviders' | 'credentialProviders' | 'resolveBinding' | 'bindings'>;
  credentials: Pick<PluginCredentialService, 'runForOperator'>;
  collaboration: Pick<CollaborationRepository, 'listFollowups' | 'getFollowup' | 'createFollowup' | 'updateFollowup'>;
  log: { warn(details: Record<string, unknown>, message: string): void };
  /** 提供方单次读取的时限。 */
  timeoutMs?: number;
}
const dayMs = 24 * 60 * 60_000;
const localPriorities = ['高', '中', '低'];
/** 用户只填日期；本群事项存的是时刻，取当天本地时间的结束。 */
const dueAt = (date: string) => new Date(`${date}T23:59:00`).toISOString();
const progressLimit = 8000;
/** 给人看的插件说明：压成一行，去掉会被当成链接、标签或格式的字符。配置项的名字带下划线，要原样留着。 */
export const shown = (text: string) => text.replace(/\s+/gu, ' ').replace(/[<>[\]()*~`]/gu, '').trim().slice(0, 200);
const sorted = (value: Record<string, unknown>) => Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1);

function localItem(row: CollaborationFollowup): FollowupItem {
  const priority = row.fields.priority;
  return { id: row.id, title: row.goal, status: row.status === 'open' ? 'open' : row.status === 'completed' ? 'done' : 'cancelled', updatedAt: row.updatedAt, version: String(row.revision),
    ...(row.ownerId ? { owner: { id: row.ownerId, ...(row.fields.ownerName ? { name: row.fields.ownerName } : {}), ...(row.ownerId.startsWith('ou_') ? { openId: row.ownerId } : {}) } } : {}),
    ...(row.dueAt ? { dueDate: localDate(Date.parse(row.dueAt)) } : {}), ...(priority && localPriorities.includes(priority) ? { priority } : {}),
    ...(row.status === 'open' ? {} : { closedAt: row.updatedAt }), ...(row.fields.signalKey ? { signalKeys: [row.fields.signalKey] } : {}), ...(row.result ? { conclusion: row.result } : {}) };
}

export class FollowupSources {
  constructor(private readonly options: FollowupSourcesOptions) {}

  private local(scope: CollaborationScope): FollowupSource {
    const { collaboration } = this.options;
    return {
      option: { id: localFollowupSource, name: '本群的跟进事项', writable: true, signals: false }, target: localFollowupSource, recordsRequester: false,
      read: async now => parseSourceData({ items: (await collaboration.listFollowups(scope)).map(localItem), complete: true, priorities: localPriorities }, undefined, now),
      get: async id => { const row = await collaboration.getFollowup(scope, id); return row && localItem(row); },
      write: async (change, { operator, assertCurrent }) => {
        await assertCurrent();
        const owner = change.owner?.openId ?? change.owner?.id;
        const fields = { ...(change.priority ? { priority: change.priority } : {}), ...(owner && change.owner?.name ? { ownerName: change.owner.name } : {}) };
        if (change.kind === 'create') {
          const existing = await collaboration.getFollowup(scope, change.dedupeKey);
          if (existing) return { id: existing.id };
          const row = await collaboration.createFollowup({ id: change.dedupeKey, scope, goal: change.title, status: 'open', progress: change.description, steps: [], sourceRefs: [], taskIds: [], externalRefs: [],
            ...(owner ? { ownerId: owner } : {}), ...(change.dueDate ? { dueAt: dueAt(change.dueDate) } : {}), fields: { ...fields, ...(change.signalKey ? { signalKey: change.signalKey } : {}) },
            createdBy: operator.openId, updatedBy: operator.openId, provenance: 'confirmed' });
          return { id: row.id };
        }
        const row = await collaboration.getFollowup(scope, change.id);
        if (!row) throw new RuntimeError('FOLLOWUP_ITEM_GONE', '这条事项已经不在了，没有写入。', 404);
        const conflict = (error: unknown) => { throw error instanceof RuntimeError && error.statusCode === 409 ? new RuntimeError('FOLLOWUP_CHANGED', '刚刚有人改过这条，没有写入。请再点一次。', 409) : error; };
        // 进展写不下时保留原内容，只是不追加这次的操作记录。
        const progress = `${row.progress ? `${row.progress}\n` : ''}${change.note}`, fits = progress.length <= progressLimit;
        await collaboration.updateFollowup(scope, change.id, { expectedRevision: Number(change.expectedVersion ?? row.revision), provenance: 'confirmed', ...(fits ? { progress } : {}),
          ...(change.status ? { status: change.status === 'open' ? 'open' : change.status === 'done' ? 'completed' : 'cancelled' } : {}),
          ...(owner ? { ownerId: owner } : {}), ...(change.dueDate ? { dueAt: dueAt(change.dueDate) } : {}), ...(Object.keys(fields).length ? { fields: { ...row.fields, ...fields } } : {}) }, operator.openId).catch(conflict);
        return { id: change.id, ...(fits ? {} : { warning: '进展已经写满，这次的操作记录没有追加。' }) };
      }
    };
  }

  private async call<T>(entry: RegisteredFollowupProvider, stage: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    let reason = '';
    const result = await callWithDeadline(signal => Promise.resolve().then(() => work(signal)).catch(error => {
      if (typeof error?.userMessage === 'string') reason = shown(error.userMessage);
      throw error;
    }), this.options.timeoutMs ?? 30_000);
    if (result.status === 'ok') return result.value;
    // 插件抛出的内容可能带凭据或业务数据，只记阶段；只有它写明可以给人看的说明才显示。
    this.options.log.warn({ provider: entry.id, stage, status: result.status }, '读取待办来源失败');
    throw new RuntimeError('FOLLOWUP_SOURCE_FAILED', result.status === 'timeout' ? `「${entry.provider.displayName}」没有在限定时间内返回。` : `读取「${entry.provider.displayName}」失败${reason ? `：${reason}` : '。'}`, 502);
  }

  private target({ provider }: RegisteredFollowupProvider, binding: PluginBinding | undefined): string | undefined {
    if (!binding) return undefined;
    try { return jsonSha256([binding.id, provider.target ? provider.target(binding.config) : [sorted(binding.config), sorted(binding.secrets)]]); } catch { return undefined; }
  }

  private plugin(entry: RegisteredFollowupProvider, scope: CollaborationScope): FollowupSource {
    const { provider } = entry, target = { botAppId: scope.appId, chatId: scope.chatId };
    const name = provider.displayName;
    const selected = this.options.host!.bindings.select(entry.plugin, target), policy = provider.write && selected?.credentials?.[provider.write.credentialProvider];
    const expected = this.target(entry, selected);
    const unchanged = (context: PluginBindingContext) => { const now = this.options.host!.bindings.select(entry.plugin, target); return now?.id === context.bindingId && now.revision === context.revision ? now : undefined; };
    /** 交给插件的这份配置，必须就是算出 target 的那一份：等待期间换了表再换回来，也不会把另一张表的内容当成这张的。 */
    const binding = async () => {
      const context = await this.options.host!.resolveBinding(entry.plugin, target).catch(() => undefined);
      if (!context) throw new RuntimeError('FOLLOWUP_SOURCE_DISABLED', `「${name}」在本群没有启用，或配置不完整。`, 409);
      const used = unchanged(context);
      if (!used || this.target(entry, used) !== expected) throw new RuntimeError('FOLLOWUP_SOURCE_CHANGED', `「${name}」的配置刚刚改过。`, 409);
      return context;
    };
    const build = async (change: FollowupChange) => {
      if (!provider.write || !policy) throw new RuntimeError('FOLLOWUP_READ_ONLY', `「${name}」没有开放写入，请到原系统处理。`, 409);
      const context = await binding();
      try {
        const command = provider.write.command(change, context);
        if (!Array.isArray(command) || !command.length || command.some(part => typeof part !== 'string')) throw new Error();
        return { context, command, write: provider.write };
      } catch (error) {
        const reason = typeof (error as { userMessage?: unknown })?.userMessage === 'string' ? shown((error as { userMessage: string }).userMessage) : '';
        throw new RuntimeError('FOLLOWUP_CHANGE_UNSUPPORTED', reason ? `「${name}」不能写入：${reason}` : `「${name}」不支持这样修改。`, 409);
      }
    };
    const checked = <T>(parse: () => T): T => {
      try { return parse(); } catch {
        this.options.log.warn({ provider: entry.id }, '待办来源返回的数据格式不对，这次读取作废');
        throw new RuntimeError('FOLLOWUP_SOURCE_INVALID', `「${name}」返回的数据格式不对，这次读取作废，没有据此提醒任何人。`, 502);
      }
    };
    return {
      target: expected,
      ...(provider.write?.title ? { storedTitle: (title: string) => { try { return String(provider.write!.title!(title)); } catch { return title; } } } : {}),
      check: async change => {
        const { context, command, write } = await build(change);
        // 新增和修改可以用不同的身份，只看这条命令对应的操作。解析不了的，写入时会拒绝。
        const resolved = await this.call(entry, 'resolveCommand', async signal => this.options.host!.credentialProviders.get(`${entry.plugin}/${write.credentialProvider}`, target)?.provider.resolveCommand?.({ binding: context, signal, args: command })).catch(() => undefined);
        return { personal: resolved !== undefined && policy?.operations[resolved.operation] === 'requester' };
      },
      option: { id: entry.id, name, writable: Boolean(policy), signals: Boolean(provider.signals),
        ...(policy ? {} : { note: provider.write ? '管理员还没有写明写入用谁的身份，目前只提醒，不能在卡片上直接修改。' : '这个来源只能读取，不能在卡片上直接修改。' }) },
      recordsRequester: provider.write?.recordsRequester === true,
      read: async (now, window) => {
        const context = await binding(), since = (days: number) => new Date(now - days * dayMs).toISOString();
        const list = await this.call(entry, 'list', signal => provider.list({ binding: context, signal, closedSince: since(window.closedDays) }));
        const signals = provider.signals && await this.call(entry, 'signals', signal => provider.signals!({ binding: context, signal, since: since(window.signalDays) }));
        return checked(() => parseSourceData(list, signals, now));
      },
      get: async (id, now) => {
        const context = await binding(), item = await this.call(entry, 'get', signal => provider.get({ binding: context, signal, id }));
        return item ? checked(() => { const parsed = parseSourceItem(item, now); if (parsed.id !== id) throw new Error(); return parsed; }) : undefined;
      },
      write: async (change, writer) => {
        const { context, command, write } = await build(change);
        const result = await this.options.credentials.runForOperator({ provider: `${entry.plugin}/${write.credentialProvider}`, command, bindingChatId: scope.chatId, ...writer,
          assertCurrent: async () => {
            await writer.assertCurrent();
            // 上面的核对要问飞书，可能等了一会儿；写入身份和目标以这一刻的配置为准。
            if (!unchanged(context)) throw new RuntimeError('FOLLOWUP_CHANGED', `「${name}」的配置刚刚改过，没有写入。`, 409);
          } });
        let notice = '';
        try { notice = shown(write.notice?.(result) ?? ''); } catch { /* 没有说明时用下面的固定文字 */ }
        if (result.timedOut) throw new FollowupUnknownResult(notice || unknownResult);
        if (result.exitCode !== 0) throw new RuntimeError('FOLLOWUP_WRITE_FAILED', `「${name}」没有接受这次修改${notice ? `：${notice}` : '。'}`, 502);
        const warning = notice ? { warning: notice } : {};
        if (change.kind !== 'create') return warning;
        try { const created = write.created(result.stdout); if (created && typeof created.id === 'string' && created.id) return { id: created.id, ...(/^https?:\/\/[^\s<>()[\]]+$/.test(created.url ?? '') ? { url: created.url } : {}), ...warning }; } catch { /* 写入已经成功，只是拿不到编号。 */ }
        return warning;
      }
    };
  }

  private entries(scope: CollaborationScope) {
    const { host } = this.options;
    return host ? [...host.followupProviders.values()].filter(entry => scopeApplies(entry.scope, { botAppId: scope.appId }) && host.bindings.select(entry.plugin, { botAppId: scope.appId, chatId: scope.chatId })?.enabled) : [];
  }
  list(scope: CollaborationScope): FollowupSourceOption[] {
    return [this.local(scope), ...this.entries(scope).map(entry => this.plugin(entry, scope))].map(source => source.option);
  }
  resolve(id: string, scope: CollaborationScope): FollowupSource {
    if (id === localFollowupSource) return this.local(scope);
    const entry = this.entries(scope).find(item => item.id === id);
    if (!entry) throw new RuntimeError('FOLLOWUP_SOURCE_UNAVAILABLE', '选择的待办来源在本群不可用：插件没有安装、没有启用，或没有绑定到这个群。', 409);
    return this.plugin(entry, scope);
  }
}
