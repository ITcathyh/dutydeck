import '../../../../tests/support/wait-for-defaults.js';
import { describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import type { Session, TaskRequestV1 } from '@dutydeck/shared';
import { larkGroupErrorReason } from '../lark/cards/alerts.js';
import { classifyUsage, usageScopeOf, cumulativeDelta, defaultUsagePricing, estimateCostUsd, measureUsage, parseUsagePricing, resolveUsageRange, UsageLedger, withExtraPricing, type UsageLedgerOptions } from './ledger.js';

const at = '2026-09-25T00:00:00.000Z';
const session = (id: string, source: string | undefined, sourceId?: string, agentId = 'claude'): Session => ({ id, agentId, state: 'idle', cwd: '/tmp', source, sourceId, runId: `run_${id}`, createdAt: at, updatedAt: at } as Session);
const request = (patch: Partial<TaskRequestV1>): TaskRequestV1 => ({ version: 1, namespace: 'runtime', key: 'request_1', sessionId: 'ses', actor: { kind: 'unspecified' }, prompt: 'p', mode: 'queue', skills: [], options: {}, sources: [], sourcePayload: {}, ...patch });
const group = session('ses_group', 'lark', 'cli_a:oc_1:group:thread:om_root');

function harness(options: Partial<UsageLedgerOptions> & { requests?: Record<string, TaskRequestV1>; now?: () => Date } = {}) {
  const repos = createRepositories(':memory:');
  const requests = options.requests ?? {};
  const notify = vi.fn(async () => {});
  const ledger = new UsageLedger({
    repositories: { usage: repos.usage, sessions: repos.sessions, agents: repos.agents, execution: { getAcceptedTask: (id: string) => requests[id] ? { request: requests[id] } : undefined } as any },
    notify, now: () => new Date('2026-09-25T08:00:00'), ...options
  });
  return { repos, ledger, notify };
}

describe('usage measurement', () => {
  it('diffs cumulative cost against the previous reading and restarts from a smaller reading', () => {
    expect(cumulativeDelta(undefined, 0.25)).toBe(0.25);
    expect(cumulativeDelta(0.25, 0.75)).toBe(0.5);
    expect(cumulativeDelta(0.75, 0.75)).toBe(0);
    expect(cumulativeDelta(0.75, 0.1)).toBe(0.1);
  });

  it('counts per-turn tokens once and prefers the reported cost over an estimate', () => {
    const reading = { usageRef: 'req_1', breakdown: { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 400, cachedWriteTokens: 50 }, cost: { amount: 0.75, currency: 'USD' } };
    expect(measureUsage({ reading, freshTokens: true, baselineCostUsd: 0.25, pricing: defaultUsagePricing })).toEqual({
      inputTokens: 1000, outputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 50, usageRef: 'req_1', costUsd: 0.5, costEstimated: false, dataStatus: 'reported', cumulativeCostUsd: 0.75, pricingSource: 'reported'
    });
    // 同一个 usageRef 再次出现：token 不再计入，成本照常求差。
    expect(measureUsage({ reading, freshTokens: false, baselineCostUsd: 0.75, pricing: defaultUsagePricing })).toEqual({ costUsd: 0, costEstimated: false, dataStatus: 'reported', cumulativeCostUsd: 0.75, pricingSource: 'reported' });
  });

  it('estimates codex turns from tokens with the price table and marks them as estimates', () => {
    // 适配器报的 inputTokens 已扣掉缓存命中，缓存单列：这是 100 万输入（其中 60 万命中缓存）+ 10 万输出。
    const tokens = { inputTokens: 400_000, outputTokens: 100_000, cacheReadTokens: 600_000 };
    // gpt-5 前缀：40 万非缓存 × 1.25 + 60 万缓存 × 0.125 + 10 万输出 × 10，单位百万 token。
    expect(estimateCostUsd(defaultUsagePricing, 'gpt-5-codex', tokens)).toBeCloseTo(0.5 + 0.075 + 1);
    expect(estimateCostUsd(defaultUsagePricing, 'gpt-5-mini', tokens)).toBeCloseTo(0.1 + 0.015 + 0.2);
    expect(estimateCostUsd(defaultUsagePricing, undefined, tokens)).toBeUndefined();
    const measured = measureUsage({ reading: { usageRef: 'req_2', breakdown: { inputTokens: 400_000, outputTokens: 100_000, cachedReadTokens: 600_000 } }, freshTokens: true, model: 'gpt-5-codex', pricing: defaultUsagePricing });
    expect(measured).toMatchObject({ costEstimated: true, dataStatus: 'estimated', inputTokens: 400_000, cacheReadTokens: 600_000 });
    expect(measured.costUsd).toBeCloseTo(1.575);
    expect(measureUsage({ freshTokens: false, pricing: defaultUsagePricing })).toEqual({ costEstimated: false, dataStatus: 'unavailable', pricingSource: 'none' });
    const custom = parseUsagePricing(JSON.stringify({ default: { inputPerMTok: 1, cachedInputPerMTok: 1, outputPerMTok: 1 }, models: [] }));
    expect(estimateCostUsd(custom, 'gpt-5', { inputTokens: 1_000_000 })).toBe(1);
    expect(() => parseUsagePricing('{"default":{}}')).toThrow();
  });
});

describe('claude pricing', () => {
  const perMTok = (model: string, tokens: Parameters<typeof estimateCostUsd>[2]) => estimateCostUsd(defaultUsagePricing, model, tokens);
  // 官方定价页：输入 / 5 分钟缓存写 / 缓存读 / 输出，单位美元每百万 token。
  const million = { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 };
  it.each([
    ['claude-fable-5-1', 10 + 12.5 + 0.25 + 50], ['claude-fable-5', 10 + 12.5 + 1 + 50],
    ['claude-opus-5-5', 4 + 5 + 0.2 + 20], ['claude-opus-5', 5 + 6.25 + 0.5 + 25], ['claude-opus-4-8', 5 + 6.25 + 0.5 + 25], ['claude-opus-4-5', 5 + 6.25 + 0.5 + 25],
    ['claude-sonnet-5-5', 2 + 2.5 + 0.1 + 10], ['claude-sonnet-5', 2 + 2.5 + 0.2 + 10], ['claude-sonnet-4-6', 3 + 3.75 + 0.3 + 15], ['claude-haiku-4-5', 1 + 1.25 + 0.1 + 5]
  ])('prices %s from the official table including cache read and write', (model, expected) => {
    expect(perMTok(model, million)).toBeCloseTo(expected);
  });

  it('accepts dated, [1m], Bedrock and Vertex spellings of a known model', () => {
    for (const name of ['claude-opus-5-5-20261001', 'CLAUDE-OPUS-5-5', 'claude-opus-5-5[1m]', 'anthropic.claude-opus-5-5', 'us.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5@20261001', 'claude-opus-5-5-latest']) {
      expect(perMTok(name, { inputTokens: 1_000_000 }), name).toBeCloseTo(4);
    }
  });

  it('never falls back to another model, another family or another vendor for unknown names', () => {
    // 未来的 5.6、没录入的 Haiku 5.5（按请求提示长度分档，账本分不了档）、别家模型、代理别名、Claude Code 的模型别名，一律未定价。
    for (const name of ['claude-opus-5-6', 'claude-opus-5-5-fast', 'claude-haiku-5-5', 'claude-sonnet-4', 'claude-opus-4-1', 'opus', 'default', 'gemini-3.8-flash', 'gemini-3.8-flash-n', 'auto_model/alwaysday1_max', 'claude', '']) {
      expect(perMTok(name, { inputTokens: 1000 }), name).toBeUndefined();
      expect(measureUsage({ reading: { usageRef: 'r', breakdown: { inputTokens: 1000 } }, freshTokens: true, model: name, pricing: defaultUsagePricing }), name)
        .toMatchObject({ dataStatus: 'unpriced', unpricedReason: 'unknown_model', pricingSource: 'unmatched', inputTokens: 1000 });
    }
    expect(estimateCostUsd(defaultUsagePricing, undefined, { inputTokens: 1000 })).toBeUndefined();
  });

  it('keeps the OpenAI prefix behaviour and the DUTYDECK_USAGE_PRICING_JSON override', () => {
    expect(perMTok('gpt-5-codex', { inputTokens: 1_000_000 })).toBeCloseTo(1.25);
    const custom = parseUsagePricing(JSON.stringify({ default: { inputPerMTok: 1, cachedInputPerMTok: 1, outputPerMTok: 1 }, models: [{ match: 'claude-opus-5-5', inputPerMTok: 9, cachedInputPerMTok: 1, outputPerMTok: 1 }] }));
    expect(estimateCostUsd(custom, 'claude-opus-5-5', { inputTokens: 1_000_000 })).toBe(9);
    // 自定义表里 default 是明确的兜底，内置表没有。
    expect(estimateCostUsd(custom, 'claude-unknown', { inputTokens: 1_000_000 })).toBe(1);
  });

  describe('DUTYDECK_USAGE_PRICING_EXTRA_JSON', () => {
    const measure = (model: string, pricing: typeof defaultUsagePricing) => measureUsage({ reading: { usageRef: 'r', breakdown: { inputTokens: 1_000_000 } }, freshTokens: true, model, pricing });
    const extra = withExtraPricing(defaultUsagePricing, JSON.stringify({ models: [{ match: 'gemini-3.8-flash-n', inputPerMTok: 0.3, cachedInputPerMTok: 0.03, outputPerMTok: 2.5 }] }));

    it('returns the built-in table itself when unset, so the recorded pricing version does not change', () => {
      expect(withExtraPricing(defaultUsagePricing, undefined)).toBe(defaultUsagePricing);
      expect(withExtraPricing(defaultUsagePricing, '  ')).toBe(defaultUsagePricing);
      expect(measure('claude-opus-5-5', defaultUsagePricing).pricingVersion).toBe('public-2026-10-v2:c0cb100c509cc8d50e6b9d250b27c342');
    });

    it('prices only the added model as custom, keeps built-in prices and still leaves unknown models unpriced', () => {
      expect(measure('gemini-3.8-flash-n', extra)).toMatchObject({ dataStatus: 'estimated', pricingSource: 'custom_model', pricingMatch: 'gemini-3.8-flash-n' });
      expect(measure('gemini-3.8-flash-n', extra).costUsd).toBeCloseTo(0.3);
      expect(measure('claude-opus-5-5', extra)).toMatchObject({ dataStatus: 'estimated', pricingSource: 'builtin_model' });
      expect(measure('claude-opus-5-5', extra).costUsd).toBeCloseTo(4);
      for (const name of ['gemini-3.8-flash', 'kimi-k2.5']) {
        expect(estimateCostUsd(extra, name, { inputTokens: 1000 }), name).toBeUndefined();
        expect(measure(name, extra), name).toMatchObject({ dataStatus: 'unpriced', pricingSource: 'unmatched' });
      }
      // 整表哈希：叠加后内置型号的版本号也会变，这是预期行为。
      expect(measure('claude-opus-5-5', extra).pricingVersion).toMatch(/^public-2026-10-v2:/);
      expect(measure('claude-opus-5-5', extra).pricingVersion).not.toBe(measure('claude-opus-5-5', defaultUsagePricing).pricingVersion);
    });

    it('replaces a base entry with the same match regardless of case and takes the extra version', () => {
      const replaced = withExtraPricing(defaultUsagePricing, JSON.stringify({ version: 'site-1', models: [{ match: 'CLAUDE-OPUS-5-5', inputPerMTok: 9, cachedInputPerMTok: 1, outputPerMTok: 1 }] }));
      expect(replaced).toMatchObject({ source: 'builtin', version: 'site-1' });
      expect(replaced.models.filter(entry => entry.match.toLowerCase() === 'claude-opus-5-5')).toHaveLength(1);
      expect(measure('claude-opus-5-5', replaced)).toMatchObject({ pricingSource: 'custom_model', costUsd: 9 });
    });

    it('replaces only the base entry with the same match and provider', () => {
      const azure = withExtraPricing(defaultUsagePricing, JSON.stringify({ models: [{ match: 'gpt-5', provider: 'azure', inputPerMTok: 9, cachedInputPerMTok: 1, outputPerMTok: 1 }] }));
      const builtin = estimateCostUsd(defaultUsagePricing, 'gpt-5', { inputTokens: 1_000_000 });
      expect(builtin).toBeDefined();
      expect(estimateCostUsd(azure, 'gpt-5', { inputTokens: 1_000_000 }, 'openai')).toBe(builtin);
      expect(estimateCostUsd(azure, 'gpt-5', { inputTokens: 1_000_000 })).toBe(builtin);
      expect(estimateCostUsd(azure, 'gpt-5', { inputTokens: 1_000_000 }, 'Azure')).toBe(9);
      expect(measureUsage({ reading: { usageRef: 'r', breakdown: { inputTokens: 1_000_000 } }, freshTokens: true, model: 'gpt-5', provider: 'openai', pricing: azure })).toMatchObject({ pricingSource: 'builtin_model', pricingMatch: 'gpt-5' });
      expect(measureUsage({ reading: { usageRef: 'r', breakdown: { inputTokens: 1_000_000 } }, freshTokens: true, model: 'gpt-5', provider: 'azure', pricing: azure })).toMatchObject({ pricingSource: 'custom_model', costUsd: 9 });
      const generic = withExtraPricing(azure, JSON.stringify({ models: [{ match: 'GPT-5', inputPerMTok: 2, cachedInputPerMTok: 1, outputPerMTok: 1 }] }));
      expect(generic.models.filter(entry => entry.match.toLowerCase() === 'gpt-5').map(entry => entry.provider)).toEqual([undefined, 'azure']);
    });

    it('rejects the same match and provider listed twice, but allows the same match under different providers', () => {
      const rate = { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 5 };
      for (const models of [[{ match: 'kimi-k2.5', ...rate }, { match: 'KIMI-K2.5', ...rate, inputPerMTok: 2 }], [{ match: 'gpt-5', provider: 'azure', ...rate }, { match: 'gpt-5', provider: 'AZURE', ...rate }]]) {
        expect(() => withExtraPricing(defaultUsagePricing, JSON.stringify({ models }))).toThrow(/^DUTYDECK_USAGE_PRICING_EXTRA_JSON 无效：.*重复出现/s);
      }
      expect(() => withExtraPricing(defaultUsagePricing, JSON.stringify({ models: [{ match: 'gpt-5', ...rate }, { match: 'gpt-5', provider: 'azure', ...rate }] }))).not.toThrow();
    });

    it.each([
      ['a default entry', JSON.stringify({ default: { inputPerMTok: 1, cachedInputPerMTok: 1, outputPerMTok: 1 }, models: [] })],
      ['invalid JSON', '{models:'],
      ['a malformed model entry', JSON.stringify({ models: [{ match: 'x', inputPerMTok: 1 }] })]
    ])('rejects %s and names the variable', (_label, json) => {
      expect(() => withExtraPricing(defaultUsagePricing, json)).toThrow(/^DUTYDECK_USAGE_PRICING_EXTRA_JSON 无效：/);
    });
  });

  it('marks claude turns as estimates and records the table provenance', () => {
    const reading = { usageRef: 'claude:msg_1', breakdown: { inputTokens: 1000, cachedReadTokens: 9000, cachedWriteTokens: 2000, outputTokens: 500 } };
    const measured = measureUsage({ reading, freshTokens: true, model: 'claude-sonnet-5-5', pricing: defaultUsagePricing });
    expect(measured).toMatchObject({ costEstimated: true, dataStatus: 'estimated', pricingSource: 'builtin_model', pricingMatch: 'claude-sonnet-5-5' });
    expect(measured.costUsd).toBeCloseTo((1000 * 2 + 9000 * 0.1 + 2000 * 2.5 + 500 * 10) / 1_000_000);
  });

  describe('a turn with sub-agents on other models', () => {
    const total = { inputTokens: 1500, cachedReadTokens: 9000, cachedWriteTokens: 2000, outputTokens: 600 };
    const split = (haiku: string) => [
      { model: 'claude-sonnet-5-5', breakdown: { inputTokens: 1000, cachedReadTokens: 9000, cachedWriteTokens: 2000, outputTokens: 500 } },
      { model: haiku, breakdown: { inputTokens: 500, outputTokens: 100 } },
    ];
    const sonnet = (1000 * 2 + 9000 * 0.1 + 2000 * 2.5 + 500 * 10) / 1_000_000;

    it('prices every model at its own rate and sums them', () => {
      const measured = measureUsage({ reading: { usageRef: 'claude:msg_9', model: 'claude-haiku-4-5 + claude-sonnet-5-5', breakdown: total, byModel: split('claude-haiku-4-5') }, freshTokens: true, model: 'claude-haiku-4-5 + claude-sonnet-5-5', pricing: defaultUsagePricing });
      expect(measured).toMatchObject({ costEstimated: true, dataStatus: 'estimated', inputTokens: 1500, outputTokens: 600, cacheReadTokens: 9000, cacheWriteTokens: 2000, pricingMatch: 'claude-sonnet-5-5 + claude-haiku-4-5' });
      expect(measured.costUsd).toBeCloseTo(sonnet + (500 * 1 + 100 * 5) / 1_000_000, 12);
    });

    it('is unpriced as a whole when one of the models has no rate', () => {
      const measured = measureUsage({ reading: { usageRef: 'claude:msg_9', breakdown: total, byModel: split('claude-haiku-9') }, freshTokens: true, model: 'x', pricing: defaultUsagePricing });
      expect(measured).toMatchObject({ dataStatus: 'unpriced', costEstimated: false, unpricedReason: 'unknown_model', inputTokens: 1500 });
      expect(measured.costUsd).toBeUndefined();
    });

    it('leaves unnamed groups unpriced even with a task model, and ignores an already counted split', () => {
      const unnamed = split('claude-haiku-4-5').map((group, index) => index ? { breakdown: group.breakdown } : group);
      const measured = measureUsage({ reading: { usageRef: 'claude:msg_9', breakdown: total, byModel: unnamed }, freshTokens: true, model: 'claude-haiku-4-5', pricing: defaultUsagePricing });
      expect(measured).toMatchObject({ dataStatus: 'unpriced', unpricedReason: 'unknown_model', inputTokens: 1500 });
      expect(measured.costUsd).toBeUndefined();
      expect(measureUsage({ reading: { usageRef: 'claude:msg_9', breakdown: total, byModel: unnamed }, freshTokens: false, model: 'claude-haiku-4-5', pricing: defaultUsagePricing }))
        .toEqual({ costEstimated: false, dataStatus: 'unavailable', pricingSource: 'none' });
    });

    it.each([
      ['cache-read mismatch', { ...total, cachedReadTokens: 9001 }, split('claude-haiku-4-5')],
      ['cache-write mismatch', { ...total, cachedWriteTokens: 1999 }, split('claude-haiku-4-5')],
      ['incomplete grouping', total, split('claude-haiku-4-5').slice(0, 1)],
      ['malformed group', total, [...split('claude-haiku-4-5'), { model: 'claude-opus-5-5' }]],
      ['invalid total count', { ...total, outputTokens: Number.MAX_SAFE_INTEGER + 1 }, split('claude-haiku-4-5')],
      ['invalid group count', total, [...split('claude-haiku-4-5'), { model: 'claude-opus-5-5', breakdown: { outputTokens: -1 } }]],
    ])('keeps known aggregate tokens without estimating when there is a %s', (_label, breakdown, byModel) => {
      const measured = measureUsage({ reading: { usageRef: 'claude:msg_9', breakdown, byModel }, freshTokens: true, model: 'claude-sonnet-5-5', pricing: defaultUsagePricing });
      expect(measured).toMatchObject({ dataStatus: 'unpriced', unpricedReason: 'usage_incomplete', inputTokens: 1500, cacheReadTokens: breakdown.cachedReadTokens });
      expect(measured.costUsd).toBeUndefined();
      expect(measured.outputTokens).toBe(Number.isSafeInteger(breakdown.outputTokens) ? breakdown.outputTokens : undefined);
    });

    it('requires a model-specific rate for the split even where an aggregate fallback exists', () => {
      const pricing = parseUsagePricing(JSON.stringify({
        default: { inputPerMTok: 1, cachedInputPerMTok: 1, outputPerMTok: 1 },
        models: [{ match: 'claude-sonnet-5-5', inputPerMTok: 2, cachedInputPerMTok: 0.1, outputPerMTok: 10, cacheWritePerMTok: 2.5 }]
      }));
      for (const [model, table] of [['gpt-5-unknown', defaultUsagePricing], ['claude-haiku-4-5', pricing]] as const) {
        const measured = measureUsage({ reading: { usageRef: 'claude:msg_9', breakdown: total, byModel: split(model) }, freshTokens: true, pricing: table });
        expect(measured).toMatchObject({ dataStatus: 'unpriced', unpricedReason: 'unknown_model', inputTokens: 1500 });
        expect(measured.costUsd).toBeUndefined();
      }
    });

    it('keeps the reported USD delta when the split cannot be reconciled', () => {
      const measured = measureUsage({ reading: { usageRef: 'claude:msg_9', breakdown: total, byModel: [], cost: { amount: 5, currency: 'USD' } },
        freshTokens: true, baselineCostUsd: 2, pricing: defaultUsagePricing });
      expect(measured).toMatchObject({ dataStatus: 'reported', costUsd: 3, costEstimated: false, inputTokens: 1500 });
    });
  });

  it('keeps the tokens but leaves the cost unknown when the reading is partial', () => {
    const reading = { usageRef: 'claude:msg_1', breakdown: { inputTokens: 1000, outputTokens: 500 }, partial: true };
    const measured = measureUsage({ reading, freshTokens: true, model: 'claude-sonnet-5-5', pricing: defaultUsagePricing });
    expect(measured).toMatchObject({ dataStatus: 'unpriced', costEstimated: false, unpricedReason: 'usage_incomplete', inputTokens: 1000, outputTokens: 500, pricingMatch: 'claude-sonnet-5-5' });
    expect(measured.costUsd).toBeUndefined();
  });
});

describe('usage classification', () => {
  it('maps task origins to the four source categories', () => {
    const lark = request({ key: 'lark:cli_a:om_1:1', actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } });
    expect(classifyUsage(group, lark, false)).toEqual({ category: 'explicit', origin: 'lark_group' });
    expect(classifyUsage(session('p', 'lark', 'cli_a:oc_p:p2p'), lark, false)).toEqual({ category: 'explicit', origin: 'lark_p2p' });
    expect(classifyUsage(group, request({ actor: { kind: 'installation_owner', id: 'installation_owner' } }), false)).toEqual({ category: 'explicit', origin: 'web' });
    expect(classifyUsage(session('w', undefined), request({}), false)).toEqual({ category: 'explicit', origin: 'web' });
    expect(classifyUsage(group, lark, true)).toEqual({ category: 'proactive', origin: 'participation' });
    expect(classifyUsage(group, request({ namespace: 'schedule' }), false)).toEqual({ category: 'scheduled', origin: 'schedule' });
    expect(classifyUsage(session('m', 'lark', 'cli_a:oc_1:group:collaboration:mandate_1'), request({ namespace: 'schedule' }), false)).toEqual({ category: 'scheduled', origin: 'mandate' });
    expect(classifyUsage(group, request({ namespace: 'automation' }), false)).toEqual({ category: 'scheduled', origin: 'ci' });
    expect(classifyUsage(session('d', 'lark-decision', 'cli_a:oc_1'), request({}), false)).toEqual({ category: 'background', origin: 'decision' });
    expect(usageScopeOf(session('polish', 'lark-reply-polish', 'cli_a:oc_1'))).toEqual({ appId: 'cli_a', chatId: 'oc_1' });
    expect(classifyUsage(session('polish', 'lark-reply-polish', 'cli_a:oc_1'), request({}), false)).toEqual({ category: 'background', origin: 'reply_polish' });
    expect(classifyUsage(session('r', 'lark-response', 'cli_a:oc_1'), request({}), false)).toEqual({ category: 'background', origin: 'response' });
    expect(classifyUsage(session('mem', 'lark-memory', 'cli_a:groups:memory'), request({}), false)).toEqual({ category: 'background', origin: 'memory' });
  });
});

describe('usage ledger', () => {
  it('records attribution, diffs claude cost across turns and ignores the completion after a reading', async () => {
    const requests = { task_1: request({ key: 'lark:cli_a:om_1:1', actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }), task_2: request({ key: 'lark:cli_a:om_2:1', actor: { kind: 'channel', id: 'ou_2', appId: 'cli_a' } }) };
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    await h.ledger.record(group, { taskId: 'task_1', attemptId: 'a1' }, { state: 'turn_usage', usageRef: 'r1', breakdown: { inputTokens: 10, outputTokens: 2 }, cost: { amount: 0.25, currency: 'USD' } });
    await h.ledger.record(group, { taskId: 'task_1', attemptId: 'a1' });
    await h.ledger.record(group, { taskId: 'task_2', attemptId: 'a2' }, { state: 'turn_usage', usageRef: 'r2', breakdown: { inputTokens: 5 }, cost: { amount: 0.75, currency: 'USD' } });
    expect(await h.repos.usage.totals({ sessionId: group.id })).toMatchObject({ entries: 2, costUsd: 0.75, inputTokens: 15, outputTokens: 2 });
    expect((await h.repos.usage.summarize('actorId', {})).map(row => [row.actorId, row.costUsd])).toEqual([['ou_2', 0.5], ['ou_1', 0.25]]);
    expect(await h.repos.usage.summarize('chatId', {})).toMatchObject([{ appId: 'cli_a', chatId: 'oc_1', entries: 2 }]);
    h.repos.close();
  });

  it('records a no-data entry for drivers without readings', async () => {
    const pty = session('ses_pty', 'lark', 'cli_a:oc_1:group:chat:oc_1', 'claude-pty');
    const h = harness({ requests: { task_1: request({ actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }) } });
    await h.repos.sessions.save(pty);
    await h.ledger.record(pty, { taskId: 'task_1', attemptId: 'a1' });
    expect(await h.repos.usage.totals({ sessionId: pty.id })).toMatchObject({ entries: 1, costUsd: 0, unavailable: 1 });
    h.repos.close();
  });

  it('attributes a work-item step to its root task and inherits the root category', async () => {
    const step = session('ses_work_1', 'work_item', 'work_1:step_1:1', 'codex');
    const requests = { root_task: request({ key: 'lark:cli_a:om_9:1', actor: { kind: 'channel', id: 'ou_9', appId: 'cli_a' } }), step_task: request({ namespace: 'work_item', key: 'work_1:step_1:1', actor: { kind: 'channel', id: 'ou_9', appId: 'cli_a' } }) };
    const h = harness({ requests, parentOf: async () => ({ parentSessionId: group.id, parentTaskId: 'root_task' }), isProactive: async (_app, _chat, messageId) => messageId === 'om_9' });
    await h.repos.sessions.save(group);
    await h.repos.sessions.save(step);
    await h.repos.agents.save({ id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'acp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false, model: 'gpt-5-codex' } as any);
    await h.ledger.record(step, { taskId: 'step_task', attemptId: 's1' }, { state: 'turn_usage', usageRef: 'r1', breakdown: { inputTokens: 1_000_000 } });
    const [row] = await h.repos.usage.summarize('category', { rootSessionId: group.id });
    expect(row).toMatchObject({ category: 'proactive', entries: 1 });
    expect(row!.estimatedCostUsd).toBeCloseTo(1.25);
    expect(await h.ledger.sessionUsage(group.id)).toMatchObject({ own: { entries: 0 }, subSteps: { entries: 1 } });
    h.repos.close();
  });

  it('books a work-item step to the person who started it when the running task belongs to someone else', async () => {
    const step = session('ses_work_2', 'work_item', 'work_2:step_1:1');
    const requests = { root_task: request({ key: 'lark:cli_a:om_9:1', actor: { kind: 'channel', id: 'ou_9', appId: 'cli_a' } }), step_task: request({ namespace: 'work_item', key: 'work_2:step_1:1', actor: { kind: 'channel', id: 'ou_2', appId: 'cli_a' } }) };
    const h = harness({ requests, parentOf: async () => ({ parentSessionId: group.id, parentTaskId: 'root_task' }), isProactive: async () => true });
    await h.repos.sessions.save(group);
    await h.repos.sessions.save(step);
    await h.ledger.record(step, { taskId: 'step_task', attemptId: 's1' }, { state: 'turn_usage', usageRef: 'r1', breakdown: { inputTokens: 10 }, cost: { amount: 0.5, currency: 'USD' } });
    const [entry] = await h.repos.usage.listEntries({});
    expect(entry).toMatchObject({ appId: 'cli_a', chatId: 'oc_1', actorId: 'ou_2', category: 'explicit', origin: 'work_item', rootSessionId: group.id });
    expect(entry!.rootTaskId).toBeUndefined();
    h.repos.close();
  });

  it('rejects new tasks once a group or bot cap is used up, but never sub-steps', async () => {
    const h = harness({ requests: { t: request({ actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }) } });
    await h.repos.sessions.save(group);
    const lark = request({ key: 'lark:cli_a:om_1:1', actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } });
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 1 });
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 5 });
    await expect(h.ledger.admit(group, lark)).resolves.toBeUndefined();
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'r1', cost: { amount: 1 } });
    await expect(h.ledger.admit(group, lark)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: expect.stringContaining('本群本月成本已达上限 $1.00（已用 $1.00）') });
    // 别的群只受 Bot 上限约束。
    const other = session('ses_other', 'lark', 'cli_a:oc_2:group:chat:oc_2');
    await expect(h.ledger.admit(other, lark)).resolves.toBeUndefined();
    await h.repos.sessions.save(other);
    await h.ledger.record(other, { taskId: 't', attemptId: 'a2' }, { usageRef: 'r2', cost: { amount: 4 } });
    await expect(h.ledger.admit(other, lark)).rejects.toMatchObject({ message: expect.stringContaining('本机器人本月成本已达上限 $5.00') });
    await expect(h.ledger.admit(session('ses_work', 'work_item', 'w:s:1'), request({ namespace: 'work_item', actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }))).resolves.toBeUndefined();
    // 下个月重新计算。
    const nextMonth = new UsageLedger({ repositories: { usage: h.repos.usage, sessions: h.repos.sessions, agents: h.repos.agents, execution: {} as any }, now: () => new Date('2026-10-01T08:00:00') });
    await expect(nextMonth.admit(group, lark)).resolves.toBeUndefined();
    h.repos.close();
  });

  it('reminds once at 75% and once at 95%, and retries a reminder whose delivery failed', async () => {
    const h = harness({ requests: { t: request({ actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }) } });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 10 });
    const spend = async (attemptId: string, cumulative: number) => {
      await h.ledger.record(group, { taskId: 't', attemptId }, { usageRef: attemptId, cost: { amount: cumulative } });
      await new Promise(resolve => setImmediate(resolve));
    };
    await spend('a1', 5);
    expect(h.notify).not.toHaveBeenCalled();
    h.notify.mockRejectedValueOnce(new Error('lark down'));
    await spend('a2', 8);
    expect(h.notify).toHaveBeenCalledTimes(1);
    await spend('a3', 8.1);
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(h.notify.mock.calls[1]).toEqual([{ appId: 'cli_a', chatId: 'oc_1' }, expect.stringContaining('本群本月成本已用 $8.10，达到月度上限 $10.00 的 81%'), expect.stringMatching(/^usage_alert_/), 'ou_1']);
    await spend('a4', 9);
    expect(h.notify).toHaveBeenCalledTimes(2);
    await spend('a5', 9.6);
    await spend('a6', 12);
    expect(h.notify).toHaveBeenCalledTimes(3);
    expect(h.notify.mock.calls[2]![1]).toContain('96%');
    h.repos.close();
  });

  it('sends one reminder when a single turn jumps past both thresholds of a bot cap, into the chat where it happened', async () => {
    const h = harness({ requests: { t: request({ actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }) } });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 1 });
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', cost: { amount: 0.99 } });
    await new Promise(resolve => setImmediate(resolve));
    await h.ledger.record(group, { taskId: 't', attemptId: 'a2' }, { usageRef: 'a2', cost: { amount: 1.2 } });
    await new Promise(resolve => setImmediate(resolve));
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]!.slice(0, 2)).toEqual([{ appId: 'cli_a', chatId: 'oc_1' }, expect.stringContaining('本机器人本月成本已用 $0.99')]);
    h.repos.close();
  });

  it('sends one used-up notice per cap and month on the first refusal, into the refused chat for a bot cap', async () => {
    const h = harness();
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const lark = request({ key: 'lark:cli_a:om_1:1', actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 1 });
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', cost: { amount: 1.2 } });
    await settle();
    h.notify.mockClear();
    // 发送失败会释放认领，下一次拒绝重发；发出之后同月不再发，判定前的检查也不再发。
    h.notify.mockRejectedValueOnce(new Error('lark down'));
    await expect(h.ledger.admit(group, lark)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await settle();
    await expect(h.ledger.admit(group, lark)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    expect(await h.ledger.refusal('cli_a', 'oc_1')).toContain('本群本月成本已达上限');
    await settle();
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(h.notify.mock.calls[1]).toEqual([{ appId: 'cli_a', chatId: 'oc_1' },
      '用量提醒：本群本月成本已达上限 $1.00（已用 $1.20），新任务不再执行，正在执行的任务不受影响。安装管理员可在 Dutydeck Web 的「用量与成本」里调高上限，否则下月 1 日起重新计算。', expect.stringMatching(/^usage_alert_/), 'ou_1']);

    // Bot 上限发到被拒的群；群记忆池不是群，被拒时不占用这一次通知。
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 1 });
    await expect(h.ledger.admit(session('ses_mem', 'lark-memory', 'cli_a:groups:memory'), request({ actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    const other = session('ses_other', 'lark', 'cli_a:oc_2:group:chat:oc_2');
    await expect(h.ledger.admit(other, lark)).rejects.toMatchObject({ message: expect.stringContaining('本机器人本月成本已达上限 $1.00（已用 $1.20）') });
    await expect(h.ledger.admit(other, lark)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await settle();
    expect(h.notify).toHaveBeenCalledTimes(3);
    expect(h.notify.mock.calls[2]!.slice(0, 2)).toEqual([{ appId: 'cli_a', chatId: 'oc_2' }, expect.stringMatching(/^用量提醒：本机器人本月成本已达上限/)]);

    // 下个月重新计算，再用满时再发一次。
    const october = new UsageLedger({ repositories: { usage: h.repos.usage, sessions: h.repos.sessions, agents: h.repos.agents, execution: { getAcceptedTask: () => undefined } as any },
      notify: h.notify, now: () => new Date('2026-10-02T08:00:00') });
    await october.record(group, { taskId: 't', attemptId: 'a2' }, { usageRef: 'a2', cost: { amount: 2.4 } });
    await settle();
    h.notify.mockClear();
    await expect(october.admit(group, lark)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await expect(october.admit(group, lark)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await settle();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![1]).toContain('用量提醒：本群本月成本已达上限 $1.00（已用 $1.20）');
    h.repos.close();
  });

  it('tells the chat each time a scheduled run is refused after the used-up notice', async () => {
    const h = harness();
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const actor = { kind: 'channel' as const, id: 'ou_1', appId: 'cli_a' };
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 1 });
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', cost: { amount: 1 } });
    await settle();
    h.notify.mockClear();
    const run = (key: string) => request({ namespace: 'schedule', key, actor });
    await expect(h.ledger.admit(group, run('session-automation:schedule:occ_1'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await settle();
    await expect(h.ledger.admit(group, run('session-automation:schedule:occ_2'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await expect(h.ledger.admit(group, request({ namespace: 'automation', key: 'session-automation:ci:ci_1', actor }))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    // 显式请求的说明在话题里的失败卡片上，不再另发。
    await expect(h.ledger.admit(group, request({ key: 'lark:cli_a:om_2:1', actor }))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await settle();
    expect(h.notify.mock.calls.map(call => call[1].split('：')[0])).toEqual(['用量提醒', '定时任务本次未执行', '定时任务本次未执行']);
    expect(h.notify.mock.calls[1]).toEqual([{ appId: 'cli_a', chatId: 'oc_1' }, expect.stringContaining('定时任务本次未执行：本群本月成本已达上限 $1.00（已用 $1.00）'), expect.stringMatching(/^usage_blocked_/), 'ou_1']);
    // 同一次运行重试时幂等键不变，飞书按键去重。
    await expect(h.ledger.admit(group, run('session-automation:schedule:occ_2'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await settle();
    expect(h.notify.mock.calls[3]![2]).toBe(h.notify.mock.calls[1]![2]);
    expect(h.notify.mock.calls[2]![2]).not.toBe(h.notify.mock.calls[1]![2]);
    h.repos.close();
  });

  it('describes the current bot and group month usage for /status', async () => {
    const h = harness({ requests: { t: request({ actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }) } });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 4 });
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', cost: { amount: 1 } });
    expect(await h.ledger.describe('cli_a', 'oc_1')).toBe('**本月用量**：本群 $1.00（上限 $4.00，已用 25%） · 本机器人 $1.00（未设上限）');
    expect(await h.ledger.describe('cli_a')).toBe('**本月用量**：本机器人 $1.00（未设上限）');
    h.repos.close();
  });
});

describe('complete pricing and provenance', () => {
  const reading = (breakdown: Record<string, number>) => ({ usageRef: 'tokens', breakdown });
  const legacyRates = { default: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 }, models: [] };

  it('prices cache-write-only usage when configured, and never calls an incomplete estimate zero', () => {
    const legacy = parseUsagePricing(JSON.stringify(legacyRates));
    const tokens = reading({ cachedWriteTokens: 1_000_000 });
    const missing = measureUsage({ reading: tokens, freshTokens: true, model: 'anything', pricing: legacy });
    expect(missing).toMatchObject({ cacheWriteTokens: 1_000_000, dataStatus: 'unpriced', unpricedReason: 'cache_write_rate_missing', pricingSource: 'custom_default', costEstimated: false });
    expect(missing.costUsd).toBeUndefined();
    const complete = parseUsagePricing(JSON.stringify({ ...legacyRates, default: { ...legacyRates.default, cacheWritePerMTok: 3 } }));
    const result = measureUsage({ reading: tokens, freshTokens: true, model: 'anything', pricing: complete });
    expect(result).toMatchObject({ costUsd: 3, dataStatus: 'estimated', pricingSource: 'custom_default' });
    expect(result.pricingVersion).not.toBe(missing.pricingVersion);
    expect(measureUsage({ reading: reading({ inputTokens: 1_000_000, cachedWriteTokens: 1 }), freshTokens: true, pricing: legacy }).costUsd).toBeUndefined();
  });

  it('keeps unknown model usage unpriced and real reported zero priced', () => {
    for (const model of [undefined, 'new-provider-model', 'gpt-5.99']) {
      const result = measureUsage({ reading: reading({ inputTokens: 10 }), freshTokens: true, model, pricing: defaultUsagePricing });
      expect(result).toMatchObject({ dataStatus: 'unpriced', inputTokens: 10, unpricedReason: 'unknown_model', pricingSource: 'unmatched' });
      expect(result.costUsd).toBeUndefined();
    }
    const result = measureUsage({ reading: { ...reading({ cachedWriteTokens: 1_000_000 }), cost: { amount: 0, currency: 'USD' } }, freshTokens: true, pricing: defaultUsagePricing });
    expect(result).toMatchObject({ dataStatus: 'reported', costUsd: 0, pricingSource: 'reported', costEstimated: false });
  });

  it('matches provider-specific custom rates only with evidence and records the rate version', () => {
    const pricing = parseUsagePricing(JSON.stringify({ version: 'contract-1', default: { ...legacyRates.default, provider: 'vendor-a' }, models: [{ ...legacyRates.default, provider: 'vendor-a', match: 'model-a', inputPerMTok: 4 }] }));
    const input = { reading: reading({ inputTokens: 1_000_000 }), freshTokens: true, model: 'model-a', pricing };
    expect(measureUsage(input)).toMatchObject({ dataStatus: 'unpriced', pricingSource: 'unmatched' });
    expect(measureUsage({ ...input, provider: 'vendor-a' })).toMatchObject({ costUsd: 4, pricingSource: 'custom_model', pricingMatch: 'model-a', pricingVersion: expect.stringMatching(/^contract-1:/) });
  });

  it('uses the frozen task model and never infers a provider from an Agent name', async () => {
    const h = harness();
    const current = { ...group, model: 'gpt-5-mini', agentId: 'anthropic-agent-name' };
    await h.repos.sessions.save(current);
    const append = vi.spyOn(h.repos.usage, 'append');
    const frozen = new UsageLedger({ repositories: { ...h.repos, execution: { getAcceptedTask: () => ({ input: { version: 2, executionOptions: { model: 'gpt-5-nano' } } }) } as any } });
    await frozen.record(current, { taskId: 't', attemptId: 'frozen-model' }, { usageRef: 'frozen', breakdown: { inputTokens: 1_000_000 } });
    expect(append.mock.calls[0]![0]).toMatchObject({ model: 'gpt-5-nano', modelSource: 'task', costUsd: 0.05 });
    append.mockClear();
    await h.ledger.record(current, { taskId: 't', attemptId: 'unknown-provider' }, { usageRef: 'one', breakdown: { inputTokens: 1_000_000 } });
    expect(append.mock.calls[0]![0]).toMatchObject({ provider: 'unknown', modelSource: 'session', model: 'gpt-5-mini', pricingSource: 'builtin_model', pricingMatch: 'gpt-5-mini' });
    await h.ledger.record(current, { taskId: 't', attemptId: 'reported-provider' }, { provider: 'actual-service', model: 'actual-model', usageRef: 'two', cost: { amount: 0.1, currency: 'USD' } });
    expect(append.mock.calls[1]![0]).toMatchObject({ provider: 'actual-service', model: 'actual-model', modelSource: 'reading', pricingSource: 'reported' });
    h.repos.close();
  });
});

describe('model reported by the ACP runtime', () => {
  const codex = session('ses_codex', undefined, undefined, 'codex');
  it('fills a missing model without the effort suffix and marks its source; configured models win', async () => {
    const h = harness();
    await h.repos.sessions.save(codex);
    const append = vi.spyOn(h.repos.usage, 'append');
    await h.ledger.record(codex, { taskId: 't', attemptId: 'with-tokens' }, { state: 'turn_usage', runtimeModel: 'gpt-5-mini[high]', usageRef: 'u1', breakdown: { inputTokens: 1_000_000 } });
    expect(append.mock.calls[0]![0]).toMatchObject({ model: 'gpt-5-mini', modelSource: 'runtime', dataStatus: 'estimated', pricingMatch: 'gpt-5-mini' });
    await h.ledger.record(codex, { taskId: 't', attemptId: 'no-tokens' }, { state: 'turn_usage', runtimeModel: 'gpt-6-astra[xhigh]' });
    await h.ledger.record(codex, { taskId: 't', attemptId: 'no-tokens' });
    expect(append).toHaveBeenCalledTimes(2); // the completed event after a reading adds no second row
    expect(append.mock.calls[1]![0]).toMatchObject({ model: 'gpt-6-astra', modelSource: 'runtime', dataStatus: 'unavailable' });
    expect((await h.repos.usage.totals({ sessionId: codex.id })).entries).toBe(2);
    const configured = { ...codex, model: 'gpt-5-nano' };
    await h.repos.sessions.save(configured);
    await h.ledger.record(configured, { taskId: 't', attemptId: 'configured' }, { state: 'turn_usage', runtimeModel: 'gpt-5-mini[high]', usageRef: 'u2', breakdown: { inputTokens: 1 } });
    expect(append.mock.calls.at(-1)![0]).toMatchObject({ model: 'gpt-5-nano', modelSource: 'session' });
    h.repos.close();
  });

  it('keeps an unpriced runtime model unpriced instead of guessing a price', () => {
    expect(measureUsage({ reading: { usageRef: 'r', breakdown: { inputTokens: 1000 } }, freshTokens: true, model: 'gpt-6-astra', pricing: defaultUsagePricing }))
      .toMatchObject({ dataStatus: 'unpriced', unpricedReason: 'unknown_model' });
  });
});

describe('terminal-mode (PTY) Claude usage in the ledger', () => {
  const pty = session('ses_pty', 'lark', 'cli_a:oc_1:group:chat:oc_1', 'claude-pty');
  const lark = (key: string) => request({ key, actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } });
  // 与 PTY 驱动在 completed 之前发的 turn_usage 读数同一形状（见 packages/pty-driver 的 claude-usage.test.ts）。
  const reading = (usageRef: string, model: string | undefined, breakdown: Record<string, number>) => ({ state: 'turn_usage', usageRef, ...(model ? { model } : {}), breakdown });

  it('books a transcript reading as an estimate from the Claude table, then ignores the completed event of the same attempt', async () => {
    const h = harness({ requests: { t1: lark('lark:cli_a:om_1:1') } });
    await h.repos.sessions.save(pty);
    await h.ledger.record(pty, { taskId: 't1', attemptId: 'a1' }, reading('claude:msg_1', 'claude-opus-5-5', { inputTokens: 1000, outputTokens: 500, cachedReadTokens: 100_000, cachedWriteTokens: 10_000 }));
    await h.ledger.record(pty, { taskId: 't1', attemptId: 'a1' });
    const [entry] = await h.repos.usage.listEntries({ sessionId: pty.id });
    expect(entry).toMatchObject({ model: 'claude-opus-5-5', modelSource: 'reading', dataStatus: 'estimated', costEstimated: true, pricingSource: 'builtin_model', pricingMatch: 'claude-opus-5-5', inputTokens: 1000, cacheReadTokens: 100_000, cacheWriteTokens: 10_000 });
    expect(entry!.costUsd).toBeCloseTo((1000 * 4 + 500 * 20 + 100_000 * 0.2 + 10_000 * 5) / 1_000_000);
    expect(await h.repos.usage.totals({ sessionId: pty.id })).toMatchObject({ entries: 1, unavailable: 0, unknownCostEntries: 0 });
    h.repos.close();
  });

  it('keeps tokens but no cost for a model without a price, and records a turn with no transcript usage as unknown, never zero', async () => {
    const h = harness({ requests: { t1: lark('lark:cli_a:om_1:1'), t2: lark('lark:cli_a:om_2:1'), t3: lark('lark:cli_a:om_3:1') } });
    await h.repos.sessions.save(pty);
    await h.ledger.record(pty, { taskId: 't1', attemptId: 'a1' }, reading('claude:msg_1', 'gemini-3.8-flash', { inputTokens: 1000, outputTokens: 10 }));
    await h.ledger.record(pty, { taskId: 't2', attemptId: 'a2' }, reading('claude:msg_2', 'claude-haiku-4-5 + claude-opus-5-5', { inputTokens: 5 }));
    await h.ledger.record(pty, { taskId: 't3', attemptId: 'a3' });
    const entries = (await h.repos.usage.listEntries({ sessionId: pty.id })).sort((a, b) => a.attemptId.localeCompare(b.attemptId));
    expect(entries.map(entry => [entry.dataStatus, entry.costUsd])).toEqual([['unpriced', undefined], ['unpriced', undefined], ['unavailable', undefined]]);
    expect(entries[0]).toMatchObject({ inputTokens: 1000, unpricedReason: 'unknown_model' });
    expect(await h.repos.usage.totals({ sessionId: pty.id })).toMatchObject({ entries: 3, costUsd: 0, pricedEntries: 0, unknownCostEntries: 3, unpriced: 2, unavailable: 1, costCoverage: 0 });
    h.repos.close();
  });

  it('says that usage is partly unknown, in the refusal and in the 75% alert, only when some is', async () => {
    const t = (n: number) => lark(`lark:cli_a:om_${n}:1`);
    const h = harness({ requests: { t1: t(1), t2: t(2), t3: t(3) } });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 4 });
    await h.ledger.record(group, { taskId: 't1', attemptId: 'a1' }, { usageRef: 'r1', cost: { amount: 3 } });
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1));
    expect(String(h.notify.mock.calls[0]![1])).not.toContain('用量未知');
    // 一次没有任何用量数据的记录：之后的告警与拒绝都带上「部分用量未知」。
    await h.ledger.record(group, { taskId: 't2', attemptId: 'a2' });
    await h.ledger.record(group, { taskId: 't3', attemptId: 'a3' }, { usageRef: 'r3', cost: { amount: 4.5 } });
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(2));
    expect(String(h.notify.mock.calls[1]![1])).toContain('部分用量未知，上限可能不准');
    await expect(h.ledger.admit(group, t(4))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: expect.stringContaining('部分用量未知，上限可能不准（1 次任务的费用未知：0 次缺单价、1 次无用量数据') });
    h.repos.close();
  });
});

describe('terminal-mode (PTY) Codex usage in the ledger', () => {
  const pty = session('ses_codex_pty', 'lark', 'cli_a:oc_1:group:chat:oc_1', 'codex-pty');
  const lark = (key: string) => request({ key, actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } });
  // 与 packages/pty-driver 的 codex-turn-usage.test.ts 中 takeTurnUsage 的读数同一形状。
  const reading = (usageRef: string, model: string, breakdown: Record<string, number>) => ({ state: 'turn_usage', usageRef, model, breakdown });

  it('books each turn increment once, estimates a priced model and keeps only tokens for an unpriced one', async () => {
    const h = harness({ requests: { t1: lark('lark:cli_a:om_1:1'), t2: lark('lark:cli_a:om_2:1'), t3: lark('lark:cli_a:om_3:1') } });
    await h.repos.sessions.save(pty);
    await h.ledger.record(pty, { taskId: 't1', attemptId: 'a1' }, reading('codex-pty:sid:resp_2', 'gpt-5-codex', { inputTokens: 400_000, outputTokens: 100_000, cachedReadTokens: 600_000, cachedWriteTokens: 0 }));
    await h.ledger.record(pty, { taskId: 't1', attemptId: 'a1' });
    await h.ledger.record(pty, { taskId: 't2', attemptId: 'a2' }, reading('codex-pty:sid:resp_3', 'gpt-6-astra', { inputTokens: 100, outputTokens: 7, cachedReadTokens: 2900, cachedWriteTokens: 0 }));
    // 恢复后重读到已入账的同一读数：这一轮记一条，但 token 不再计入。
    await h.ledger.record(pty, { taskId: 't3', attemptId: 'a3' }, reading('codex-pty:sid:resp_3', 'gpt-6-astra', { inputTokens: 100, outputTokens: 7, cachedReadTokens: 2900, cachedWriteTokens: 0 }));
    const entries = (await h.repos.usage.listEntries({ sessionId: pty.id })).sort((a, b) => a.attemptId.localeCompare(b.attemptId));
    expect(entries.map(entry => [entry.dataStatus, entry.inputTokens, entry.cacheReadTokens, entry.usageRef])).toEqual([
      ['estimated', 400_000, 600_000, 'codex-pty:sid:resp_2'], ['unpriced', 100, 2900, 'codex-pty:sid:resp_3'], ['unavailable', undefined, undefined, undefined]]);
    expect(entries[0]!.costUsd).toBeCloseTo(1.575);
    expect(entries[1]).toMatchObject({ model: 'gpt-6-astra', modelSource: 'reading', unpricedReason: 'unknown_model' });
    expect(entries[1]!.costUsd).toBeUndefined();
    h.repos.close();
  });

  it('reports Codex terminal amounts but keeps them out of the cap refusal, the 75%/95% alerts and the /status percentage', async () => {
    const h = harness({ requests: { t1: lark('lark:cli_a:om_1:1'), t2: lark('lark:cli_a:om_2:1'), t3: lark('lark:cli_a:om_3:1') } });
    await h.repos.sessions.save(pty); await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 2 });
    // $2.25 of Codex terminal estimate alone: already over the cap if it counted.
    await h.ledger.record(pty, { taskId: 't1', attemptId: 'a1' }, reading('codex-pty:sid:resp_1', 'gpt-5-codex', { inputTokens: 1_000_000, outputTokens: 100_000 }));
    await new Promise(resolve => setImmediate(resolve));
    const month = await h.ledger.summary();
    expect(month.month.totals).toMatchObject({ entries: 1, pricedEntries: 1, capExcludedCostUsd: expect.closeTo(2.25) });
    expect(month.month.totals.costUsd).toBeCloseTo(2.25);
    expect(h.notify).not.toHaveBeenCalled();
    await expect(h.ledger.admit(pty, lark('lark:cli_a:om_2:1'))).resolves.toBeUndefined();
    // /status：已用比例与入账前一致，Codex 终端这条仍按「无用量」计。
    expect(await h.ledger.describe('cli_a')).toBe('**本月用量**：本机器人 $0.00（上限 $2.00，已用 0%）；另有 1 次费用未知（0 次缺费率、1 次无用量），美元上限不覆盖这部分');
    // 其他来源照常计入：$1.6 到 80%，提醒里的已用金额不含 Codex 终端的 $2.25。
    await h.ledger.record(group, { taskId: 't2', attemptId: 'a2' }, { usageRef: 'r2', cost: { amount: 1.6 } });
    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledTimes(1));
    expect(String(h.notify.mock.calls[0]![1])).toContain('本机器人本月成本已用 $1.60，达到月度上限 $2.00 的 80%');
    await h.ledger.record(group, { taskId: 't3', attemptId: 'a3' }, { usageRef: 'r3', cost: { amount: 2 } });
    await expect(h.ledger.admit(pty, lark('lark:cli_a:om_4:1'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED',
      message: expect.stringContaining('（已用 $2.00），新任务不再执行') });
    await expect(h.ledger.refusal('cli_a', 'oc_1')).resolves.toContain('1 次任务的费用未知：0 次缺单价、1 次无用量数据');
    h.repos.close();
  });
});

describe('usage report (drill-down)', () => {
  // 两个型号 × 两个日期（含一个归到根任务的子步骤），日期按本地时区切分，与 SQLite 的 localtime 一致。
  const root = session('ses_root', 'lark', 'cli_a:oc_1:group:thread:om_root');
  const step = session('ses_step', 'work_item', 'work_1:step_1:1', 'codex');
  const lark = (key: string) => request({ key, actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } });
  async function seeded() {
    let now = new Date('2026-09-24T10:00:00');
    const h = harness({ requests: { t1: lark('lark:cli_a:om_1:1'), t2: lark('lark:cli_a:om_2:1'), step_task: request({ namespace: 'work_item', key: 'work_1:step_1:1', actor: { kind: 'channel', id: 'ou_1', appId: 'cli_a' } }) },
      parentOf: async () => ({ parentSessionId: root.id, parentTaskId: 't1' }), now: () => now });
    await h.repos.sessions.save(root); await h.repos.sessions.save(step);
    const usage = (ref: string, model: string, inputTokens: number) => ({ state: 'turn_usage', usageRef: ref, model, breakdown: { inputTokens, outputTokens: 0 } });
    await h.ledger.record(root, { taskId: 't1', attemptId: 'a1' }, usage('r1', 'claude-opus-5-5', 1_000_000));          // 09-24 opus $4
    await h.ledger.record(step, { taskId: 'step_task', attemptId: 's1' }, usage('r2', 'gpt-5-codex', 1_000_000));       // 09-24 子步骤 gpt-5 $1.25
    now = new Date('2026-09-25T09:00:00');
    await h.ledger.record(root, { taskId: 't2', attemptId: 'a2' }, usage('r3', 'claude-sonnet-5-5', 1_000_000));        // 09-25 sonnet $2
    await h.ledger.record(root, { taskId: 't2', attemptId: 'a3' }, usage('r4', 'gemini-3.8-flash', 1_000_000));         // 09-25 未定价
    await h.ledger.record(root, { taskId: 't2', attemptId: 'a4' });                                                     // 09-25 无用量
    return h;
  }

  it('agrees with the grand total in every breakdown, and never turns unknown into zero cost', async () => {
    const h = await seeded();
    const report = await h.ledger.report({ from: '2026-09-24', to: '2026-09-25' });
    expect(report.range).toMatchObject({ from: '2026-09-24', to: '2026-09-25' });
    expect(report.totals).toMatchObject({ entries: 5, unpriced: 1, unavailable: 1, unknownCostEntries: 2, pricedEntries: 3 });
    expect(report.totals.costUsd).toBeCloseTo(4 + 1.25 + 2);
    expect(report.daily.map(row => [row.day, row.entries, Number(row.costUsd.toFixed(2)), row.unknownCostEntries])).toEqual([['2026-09-24', 2, 5.25, 0], ['2026-09-25', 3, 2, 2]]);
    for (const part of [report.daily, report.models, report.agents, report.bots, report.origins]) {
      expect(part.reduce((sum, row) => sum + row.entries, 0)).toBe(5);
      expect(part.reduce((sum, row) => sum + row.costUsd, 0)).toBeCloseTo(report.totals.costUsd);
      expect(part.reduce((sum, row) => sum + row.unknownCostEntries, 0)).toBe(2);
    }
    expect(report.models.map(row => [row.model, row.entries, row.unknownCostEntries])).toEqual(expect.arrayContaining([['gemini-3.8-flash', 1, 1], [undefined, 1, 1]]));
    expect(report.options).toMatchObject({ agentIds: ['claude', 'codex'], appIds: ['cli_a'], origins: ['lark_group', 'work_item'] });
    expect(report.options.models).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-3.8-flash', 'gpt-5-codex', null]);
    expect(report.timezone.name).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    h.repos.close();
  });

  it('filters by model, agent and origin and keeps the day split; the options ignore the other filters', async () => {
    const h = await seeded();
    const opus = await h.ledger.report({ from: '2026-09-24', to: '2026-09-25', model: 'claude-opus-5-5' });
    expect(opus.totals).toMatchObject({ entries: 1 });
    expect(opus.daily.map(row => row.day)).toEqual(['2026-09-24']);
    expect(opus.options.models).toHaveLength(5);
    expect((await h.ledger.report({ from: '2026-09-24', to: '2026-09-25', agentId: 'codex' })).totals.costUsd).toBeCloseTo(1.25);
    expect((await h.ledger.report({ from: '2026-09-24', to: '2026-09-25', origin: 'work_item' })).totals.entries).toBe(1);
    expect((await h.ledger.report({ from: '2026-09-25', to: '2026-09-25' })).totals.entries).toBe(3);
    expect((await h.ledger.report({ from: '2026-09-26', to: '2026-09-30' })).totals).toMatchObject({ entries: 0, costCoverage: null });
    h.repos.close();
  });

  it('lists the tasks behind a range with the sub-step inside its root task, and the page rows add up to the report total', async () => {
    const h = await seeded();
    const query = { from: '2026-09-24', to: '2026-09-25' };
    const report = await h.ledger.report(query);
    const page = await h.ledger.tasks(query, { limit: 1, offset: 0 });
    const rest = await h.ledger.tasks(query, { limit: 10, offset: 1 });
    expect(page.total).toBe(2);
    const rows = [...page.tasks, ...rest.tasks];
    expect(rows.map(row => row.taskId).sort()).toEqual(['t1', 't2']);
    expect(rows.reduce((sum, row) => sum + row.entries, 0)).toBe(report.totals.entries);
    expect(rows.reduce((sum, row) => sum + row.costUsd, 0)).toBeCloseTo(report.totals.costUsd);
    expect(rows.find(row => row.taskId === 't1')).toMatchObject({ sessionId: 'ses_root', entries: 2, subStepEntries: 1, models: ['claude-opus-5-5', 'gpt-5-codex'] });
    expect(rows.find(row => row.taskId === 't2')).toMatchObject({ entries: 3, unknownCostEntries: 2 });
    h.repos.close();
  });

  it('reads the original split on the filtered task page without recounting a replay or repricing history', async () => {
    const h = harness({ parentOf: async () => ({ parentSessionId: root.id, parentTaskId: 'root' }) });
    try {
      await h.repos.sessions.save(root);
      await h.repos.sessions.save(step);
      const model = 'claude-haiku-4-5 + claude-sonnet-5-5';
      const reading = (usageRef: string) => ({
        state: 'turn_usage', usageRef, model,
        breakdown: { inputTokens: 2_000_000, outputTokens: 0, cachedReadTokens: 4, cachedWriteTokens: 2 },
        byModel: [
          { model: 'claude-haiku-4-5', breakdown: { inputTokens: 1_000_000, outputTokens: 0, cachedReadTokens: 4 } },
          { model: 'claude-sonnet-5-5', breakdown: { inputTokens: 1_000_000, outputTokens: 0, cachedWriteTokens: 2 } },
        ],
      });
      const event = (target: Session, sequence: number, attemptId: string, taskId: string, data: unknown) =>
        h.repos.events.append({ sessionId: target.id, id: `event_${sequence}`, sequence, attemptId, taskId, type: 'status', timestamp: at, data });

      // Unrelated readings on the same attempt must never replace the event the ledger booked.
      await event(step, 1, 'first', 'other-task', { ...reading('new-ref'), byModel: [] });
      await event(step, 2, 'first', 'step', { ...reading('other-ref'), byModel: [] });
      await event(step, 3, 'first', 'step', reading('new-ref'));
      await h.ledger.record(step, { taskId: 'step', attemptId: 'first' }, reading('new-ref'));
      await event(step, 4, 'first', 'step', { ...reading('new-ref'), byModel: [] });
      await event(step, 5, 'duplicate', 'step', reading('new-ref'));
      await h.ledger.record(step, { taskId: 'step', attemptId: 'duplicate' }, reading('new-ref'));

      await event(root, 6, 'historical', 'old', reading('old-ref'));
      await h.repos.usage.append({ id: 'usage_old', taskId: 'old', attemptId: 'historical', sessionId: root.id, agentId: root.agentId, category: 'explicit',
        origin: 'web', recordedAt: new Date('2026-09-24T08:00:00').toISOString(), model, usageRef: 'old-ref', dataStatus: 'unpriced', costEstimated: false,
        inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 4, cacheWriteTokens: 2, unpricedReason: 'unknown_model' });

      const query = { from: '2026-09-24', to: '2026-09-25', model };
      const first = await h.ledger.tasks(query, { limit: 1, offset: 0 });
      const next = await h.ledger.tasks(query, { limit: 1, offset: 1 });
      expect(first).toMatchObject({ total: 2, tasks: [{ taskId: 'root', entries: 2, inputTokens: 2_000_000, costUsd: expect.closeTo(3.0000054, 10),
        modelBreakdowns: [{ attemptId: 'first', matchesTotal: true, partial: false, costUsd: expect.closeTo(3.0000054, 10), costEstimated: true,
          groups: [
            { model: 'claude-haiku-4-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 4 },
            { model: 'claude-sonnet-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 2 }
          ] }] }] });
      expect(next.tasks[0]).toMatchObject({ taskId: 'old', entries: 1, unknownCostEntries: 1, modelBreakdowns: [{ attemptId: 'historical', matchesTotal: true, costEstimated: false }] });
      expect(next.tasks[0]?.modelBreakdowns?.[0]).not.toHaveProperty('costUsd');
      expect((await h.ledger.tasks({ ...query, origin: 'web' }, { limit: 10, offset: 0 })).tasks.map(row => row.taskId)).toEqual(['old']);
      const report = await h.ledger.report(query);
      expect(report.totals).toMatchObject({ entries: 3, inputTokens: 4_000_000, costUsd: expect.closeTo(3.0000054, 10), unknownCostEntries: 2 });
    } finally { h.repos.close(); }
  });

  it('defaults to the last 30 days and rejects malformed or inverted ranges', async () => {
    expect(resolveUsageRange({}, new Date('2026-09-25T08:00:00'))).toMatchObject({ from: '2026-08-27', to: '2026-09-25' });
    expect(resolveUsageRange({ from: '2026-09-25', to: '2026-09-25' }, new Date('2026-09-25T08:00:00'))).toMatchObject({ since: new Date('2026-09-25T00:00:00').toISOString(), until: new Date('2026-09-26T00:00:00').toISOString() });
    expect(() => resolveUsageRange({ from: '2026-02-30' }, new Date())).toThrow(/YYYY-MM-DD/);
    expect(() => resolveUsageRange({ from: '09-25' }, new Date())).toThrow(/YYYY-MM-DD/);
    expect(() => resolveUsageRange({ from: '2026-09-26', to: '2026-09-25' }, new Date())).toThrow(/不能晚于/);
  });
});

it('reuses unfiltered distributions and keeps date-range choices when selected filters match nothing', async () => {
  const h = harness();
  try {
    await h.repos.usage.append({ id: 'one', attemptId: 'one', recordedAt: at, sessionId: 's', taskId: 't', category: 'explicit', origin: 'web', agentId: 'a', model: 'm1', appId: 'bot1', costUsd: 0, inputTokens: 0, costEstimated: false, dataStatus: 'reported' });
    await h.repos.usage.append({ id: 'two', attemptId: 'two', recordedAt: at, sessionId: 's', taskId: 't2', category: 'explicit', origin: 'web', agentId: 'b', appId: 'bot2', costEstimated: false, dataStatus: 'unavailable' });
    const summarize = vi.spyOn(h.repos.usage, 'summarize');
    const choices = vi.spyOn(h.repos.usage, 'listOptions');
    const full = await h.ledger.report({});
    expect(summarize).toHaveBeenCalledTimes(5);
    expect(choices).not.toHaveBeenCalled();
    expect(full.options).toEqual({ models: ['m1', null], agentIds: ['a', 'b'], appIds: ['bot1', 'bot2'], origins: ['web'] });
    const empty = await h.ledger.report({ model: 'm1', appId: 'bot2' });
    expect(empty.totals.entries).toBe(0);
    expect(empty.models).toEqual([]);
    expect(empty.options).toEqual(full.options);
    expect(choices).toHaveBeenCalledTimes(1);
  } finally { h.repos.close(); }
});

describe('token, task and personal caps', () => {
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const person = (id: string) => ({ kind: 'channel' as const, id, appId: 'cli_a' });
  const ask = (key: string, id = 'ou_1') => request({ key: `lark:cli_a:${key}:1`, actor: person(id) });
  const requests = { t: ask('t'), u2: ask('u2', 'ou_2') };
  const tail = '新任务不再执行，正在执行的任务不受影响。安装管理员可在 Dutydeck Web 的「用量与成本」里调高上限，否则下月 1 日起重新计算。';

  it('counts input, cache writes and output toward a token cap, leaves cache reads out and reports turns without usage', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyTokens: 1000 });
    await h.ledger.record(group, { taskId: 't', attemptId: 'blind' });
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', breakdown: { inputTokens: 500, cachedWriteTokens: 100, outputTokens: 199, cachedReadTokens: 50_000 } });
    await settle();
    await expect(h.ledger.admit(group, ask('om_1'))).resolves.toBeUndefined();
    expect(h.notify.mock.calls.map(call => call[1])).toEqual([
      '用量提醒：本群本月token 用量已用 799，达到月度上限 1,000 的 79%。用满上限后新任务会被拒绝，正在执行的任务不受影响。注意：有 1 次任务没有用量数据，token 上限只按读到的数量计算，可能偏低。'
    ]);
    await h.ledger.record(group, { taskId: 't', attemptId: 'a2' }, { usageRef: 'a2', breakdown: { inputTokens: 201 } });
    await settle();
    const refused = `本群本月token 用量已达上限 1,000（已用 1,000），${tail}注意：有 1 次任务没有用量数据，有 1 次任务只读到部分 token，token 上限只按读到的数量计算，可能偏低。`;
    await expect(h.ledger.admit(group, ask('om_2'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: refused });
    // 群里的失败卡片原样展示这类说明。
    expect(larkGroupErrorReason({ message: refused })).toBe(refused);
    h.repos.close();
  });

  it('counts dispatched root tasks only, never exceeds the cap under concurrent dispatch and alerts tasks on their own', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 1, monthlyTasks: 4 });
    // 子步骤与内部任务不占次数。
    await h.ledger.admit({ ...group, source: 'work_item' }, request({ namespace: 'work_item', key: 'step' }));
    await h.ledger.admit(session('ses_judge', 'lark-decision', 'cli_a:oc_1:decision'), request({ key: 'judge', actor: person('ou_1') }));
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) => h.ledger.admit(group, ask(`om_${index}`))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(4);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    const full = `本机器人本月任务次数已达上限 4 次（已用 4 次），${tail}`;
    expect(rejected.reason).toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: full });
    expect(larkGroupErrorReason({ message: full })).toBe(full);
    // 同一条消息换会话或重试（turn 变了）不另计次，次数用满也放行。
    const first = results.findIndex(result => result.status === 'fulfilled');
    await expect(h.ledger.admit(group, request({ key: `lark:cli_a:om_${first}:2`, actor: person('ou_1') }))).resolves.toBeUndefined();
    expect((await h.ledger.summary()).caps[0]!.used.tasks).toBe(4);
    // 次数用满只拦计次的任务，内部任务（如回复润色）仍可执行。
    await expect(h.ledger.admit(session('ses_polish', 'lark-reply-polish', 'cli_a:oc_1:polish'), request({ key: 'polish', actor: person('ou_1') }))).resolves.toBeUndefined();
    await settle();
    const texts = () => h.notify.mock.calls.map(call => String(call[1]));
    expect(texts().filter(text => text.includes('任务次数已用'))).toHaveLength(1);
    expect(texts().filter(text => text.startsWith(`用量提醒：${full}`))).toHaveLength(1);
    // 同一上限的金额指标另外提醒，也另外发一次用满通知。
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', cost: { amount: 1.5 } });
    await settle();
    expect(texts().filter(text => text.includes('本月成本已用 $1.50'))).toHaveLength(1);
    await expect(h.ledger.admit(group, ask('om_more'))).rejects.toMatchObject({ message: `本机器人本月成本已达上限 $1.00（已用 $1.50），任务次数已达上限 4 次（已用 4 次），${tail}` });
    await settle();
    expect(texts().filter(text => text.startsWith('用量提醒：本机器人本月成本已达上限'))).toHaveLength(1);
    h.repos.close();
  });

  it('limits one person without blocking others or unattributed runs, and keeps their numbers out of the group', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyTasks: 1 });
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyTasks: 3 });
    await h.ledger.admit(group, ask('om_1'));
    const mine = `你在本机器人本月任务次数已达上限 1 次（已用 1 次），${tail}`;
    const inGroup = '本次任务没有执行，原因已私信给你。';
    await expect(h.ledger.admit(group, ask('om_2'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: inGroup });
    expect(larkGroupErrorReason({ message: inGroup })).toBe(inGroup);
    // 带数字的个人说明即使传到群卡片，也不原样显示。
    expect(larkGroupErrorReason({ message: mine })).not.toContain('已用');
    // 之后每次被拒都把详情私信给本人，群里说的「已私信」始终成立。
    await expect(h.ledger.admit(group, ask('om_2b'))).rejects.toMatchObject({ message: inGroup });
    expect(h.notify.mock.calls.map(call => call[1]).filter(text => text.includes(mine))).toEqual([`用量提醒：${mine}`, `本次任务没有执行：${mine}`]);
    // 定时任务按创建人归属。
    await expect(h.ledger.admit(group, request({ namespace: 'schedule', key: 'session-automation:schedule:occ_1', actor: person('ou_1') }))).rejects.toMatchObject({ message: inGroup });
    await settle();
    // 提醒、用满通知、定时任务未执行都只私信本人。
    expect(h.notify.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of h.notify.mock.calls) expect(call[0]).toEqual({ appId: 'cli_a', openId: 'ou_1' });
    // 别人、没有请求人的任务只受群和机器人上限约束。
    await h.ledger.admit(group, ask('om_3', 'ou_2'));
    await h.ledger.admit(group, request({ key: 'lark:cli_a:om_4:1' }));
    expect(await h.ledger.refusal('cli_a', 'oc_1')).toContain('本群本月任务次数已达上限 3 次');
    // 个人和群同时用满时先报个人。
    await expect(h.ledger.admit(group, ask('om_5'))).rejects.toMatchObject({ message: inGroup });
    await expect(h.ledger.admit(group, ask('om_6', 'ou_2'))).rejects.toMatchObject({ message: expect.stringContaining('本群本月任务次数已达上限 3 次') });
    h.repos.close();
  });

  it('says so in the group when the private explanation could not be delivered, and does not message people about refused internal runs', async () => {
    const h = harness({ requests });
    await h.ledger.setCap({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyCostUsd: 1 });
    await h.repos.usage.append({ id: 'usage_1', recordedAt: '2026-09-24T00:00:00.000Z', appId: 'cli_a', chatId: 'oc_9', actorId: 'ou_1', sessionId: 's', taskId: 't', attemptId: 'a', category: 'explicit', origin: 'lark_group', agentId: 'claude', costUsd: 2, costEstimated: false, dataStatus: 'reported' });
    h.notify.mockRejectedValueOnce(new Error('not reachable'));
    const undelivered = '本次任务没有执行。原因需要私信给你，但私信没有发出去；请私聊本机器人再发一次任务查看。';
    await expect(h.ledger.admit(group, ask('om_1'))).rejects.toMatchObject({ message: undelivered });
    expect(larkGroupErrorReason({ message: undelivered })).toBe(undelivered);
    await expect(h.ledger.admit(group, ask('om_2'))).rejects.toMatchObject({ message: '本次任务没有执行，原因已私信给你。' });
    const sent = h.notify.mock.calls.length;
    await expect(h.ledger.admit(session('ses_judge', 'lark-decision', 'cli_a:oc_1:decision'), request({ key: 'judge', actor: person('ou_1') }))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: expect.not.stringContaining('$') });
    await settle();
    expect(h.notify).toHaveBeenCalledTimes(sent);
    h.repos.close();
  });

  it('gives a comparison with no root task one slot, keyed by the work item, after checking every cap', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyTasks: 1 });
    const compare = (id: string, actor = person('ou_1')) => h.ledger.admitWorkItem(group, id, actor);
    await compare('work_1');
    await expect(compare('work_1')).resolves.toBeUndefined();
    await expect(compare('work_2')).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: expect.stringContaining('本机器人本月任务次数已达上限 1 次（已用 1 次）') });
    await expect(h.ledger.admit(group, ask('om_1'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    await h.ledger.setCap({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyTasks: 1 });
    await expect(compare('work_3')).rejects.toMatchObject({ message: '本次任务没有执行，原因已私信给你。' });
    // 不属于任何机器人的会话不受上限约束。
    await expect(h.ledger.admitWorkItem(session('ses_web', undefined), 'work_4', { kind: 'installation_owner', id: 'installation_owner' })).resolves.toBeUndefined();
    h.repos.close();
  });

  it('lets background work start after the task count is used up, but not after the cost cap or the automatic allowance is used up', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyTasks: 1 });
    await h.ledger.admit(group, ask('om_1'));
    expect(await h.ledger.refusal('cli_a')).toContain('任务次数');
    expect(await h.ledger.backgroundRefusal('cli_a')).toBeUndefined();
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 1 });
    vi.spyOn(h.repos.usage, 'totals').mockImplementation(async () => ({ entries: 1, tokenEntries: 1, costUsd: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }) as never);
    expect(await h.ledger.backgroundRefusal('cli_a')).toContain('上限');
    h.repos.close();
    const limited = harness({ requests, backgroundLimits: { bots: { cli_a: 0 } } });
    expect(await limited.ledger.backgroundRefusal('cli_a')).toContain('自动任务');
    limited.repos.close();
  });

  it('does not spend a task slot on an automatic run refused by the automatic allowance, and alerts only for accepted runs', async () => {
    const h = harness({ requests, backgroundLimits: { bots: { cli_a: 0 } } });
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyTasks: 1 });
    await expect(h.ledger.admit(group, request({ namespace: 'schedule', key: 'session-automation:schedule:occ_1', actor: person('ou_1') }))).rejects.toMatchObject({ code: 'USAGE_BACKGROUND_CAP_EXCEEDED' });
    await settle();
    expect(h.notify).not.toHaveBeenCalled();
    await expect(h.ledger.admit(group, ask('om_1'))).resolves.toBeUndefined();
    h.repos.close();
  });

  it('checks and books a scheduled run in its own session against the chat the schedule belongs to', async () => {
    const run = request({ namespace: 'schedule', key: 'session-automation:schedule:occ_1', sessionId: 'ses_fresh', actor: person('ou_1') });
    const h = harness({ requests: { scheduled: run }, sourceSession: async item => item.id === 'ses_fresh' ? group.id : undefined });
    const fresh = session('ses_fresh', 'schedule', 'schedule_1');
    await h.repos.sessions.save(group); await h.repos.sessions.save(fresh);
    await h.ledger.record(fresh, { attemptId: 'a1', taskId: 'scheduled' } as any, { usageRef: 'r1', breakdown: { inputTokens: 10 }, cost: { amount: 2, currency: 'USD' } });
    expect(await h.repos.usage.totals({ appId: 'cli_a', chatId: 'oc_1', actorId: 'ou_1' })).toMatchObject({ entries: 1, costUsd: 2 });
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 1 });
    await expect(h.ledger.admit(fresh, run)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED', message: expect.stringContaining('本群本月成本已达上限 $1.00（已用 $2.00）') });
    h.repos.close();
  });

  it('sums a person\'s money and tokens across chats', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    const direct = session('ses_dm', 'lark', 'cli_a:oc_dm:p2p');
    await h.repos.sessions.save(direct);
    await h.ledger.setCap({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyCostUsd: 1 });
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', cost: { amount: 0.6 } });
    await h.ledger.record(direct, { taskId: 't', attemptId: 'a2' }, { usageRef: 'a2', cost: { amount: 0.6 } });
    await h.ledger.record(group, { taskId: 'u2', attemptId: 'b1' }, { usageRef: 'b1', cost: { amount: 5 } });
    await expect(h.ledger.admit(direct, ask('om_1'))).rejects.toMatchObject({ message: `你在本机器人本月成本已达上限 $1.00（已用 $1.20），${tail}` });
    await expect(h.ledger.admit(group, ask('om_2', 'ou_2'))).resolves.toBeUndefined();
    h.repos.close();
  });

  it('starts over on the first day of the next local month', async () => {
    let now = new Date('2026-09-30T23:59:59');
    const h = harness({ requests, now: () => now });
    await h.repos.sessions.save(group);
    await h.ledger.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyTasks: 1, monthlyTokens: 100 });
    await h.ledger.admit(group, ask('om_1'));
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', breakdown: { inputTokens: 100 } });
    await expect(h.ledger.admit(group, ask('om_2'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    now = new Date('2026-10-01T00:00:00');
    await expect(h.ledger.admit(group, ask('om_3'))).resolves.toBeUndefined();
    h.repos.close();
  });

  it('keeps omitted metrics, clears null ones and warns where a money cap cannot bite', async () => {
    const h = harness({ requests });
    await h.repos.sessions.save(group);
    const target = { scope: 'group' as const, appId: 'cli_a', chatId: 'oc_1' };
    expect((await h.ledger.setCap({ ...target, monthlyCostUsd: 5 })).warnings).toEqual([]);
    await h.ledger.record(group, { taskId: 't', attemptId: 'a1' }, { usageRef: 'a1', breakdown: { inputTokens: 10, outputTokens: 1 } });
    expect((await h.ledger.setCap({ ...target, monthlyTasks: 3 }))).toMatchObject({ monthlyCostUsd: 5, monthlyTasks: 3, used: { tokens: 11 },
      warnings: ['金额上限目前拦不住这些型号，建议改设次数或 token。'] });
    const cleared = await h.ledger.setCap({ ...target, monthlyCostUsd: null });
    expect(cleared).toMatchObject({ monthlyTasks: 3, warnings: [] });
    expect(cleared.monthlyCostUsd).toBeUndefined();
    await expect(h.ledger.setCap({ ...target, monthlyTasks: null })).rejects.toMatchObject({ code: 'USAGE_CAP_EMPTY' });
    await expect(h.ledger.setCap({ scope: 'bot', appId: 'cli_a' })).rejects.toMatchObject({ code: 'USAGE_CAP_EMPTY' });
    // 有任何一条已计价的近期记录就不再提示。
    await h.ledger.record(group, { taskId: 't', attemptId: 'a2' }, { usageRef: 'a2', cost: { amount: 0.1 } });
    expect((await h.ledger.setCap({ ...target, monthlyCostUsd: 5 })).warnings).toEqual([]);
    await h.ledger.record(group, { taskId: 't', attemptId: 'blind' });
    expect((await h.ledger.setCap({ ...target, monthlyTokens: 100 })).warnings).toEqual(['注意：有 2 次任务没有用量数据，token 上限只按读到的数量计算，可能偏低。']);
    expect((await h.ledger.summary()).caps).toEqual([expect.objectContaining({ monthlyTokens: 100, used: expect.objectContaining({ unknownTokenEntries: 2 }) })]);
    expect(await h.ledger.describe('cli_a', 'oc_1')).toContain('；token 用量 11，上限 100，已用 11%；任务次数 0 次，上限 3 次，已用 0%；有 2 次任务没有用量数据');
    h.repos.close();
  });
});
