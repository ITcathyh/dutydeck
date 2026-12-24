import { afterEach, describe, expect, it } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { rememberSecretValues } from '../platform/secret-redaction.js';
import { publicRunSummaries } from './run-excerpt.js';

let repos: ReturnType<typeof createRepositories>;
afterEach(() => repos?.close?.());

/** 经真实存储层读出一轮答复，再走服务端的摘录出口。 */
async function answerExcerpt(answer: string) {
  repos = createRepositories(':memory:');
  const at = '2026-01-01T00:00:00.000Z';
  await repos.tasks.save({ id: 't1', sessionId: 's', prompt: 'p', status: 'completed', createdAt: at, updatedAt: at });
  await repos.events.append({ id: 'e1', sessionId: 's', taskId: 't1', sequence: 1, type: 'text', timestamp: at, data: { text: answer } });
  await repos.events.append({ id: 'e2', sessionId: 's', taskId: 't1', sequence: 2, type: 'completed', timestamp: at, data: { outcome: 'completed' } });
  return publicRunSummaries(await repos.tasks.listRunSummaries!())[0]!.answerExcerpt ?? '';
}
const askExcerpt = (question: string) => publicRunSummaries(
  [{ sessionId: 's', taskId: 't', prompt: 'p', status: 'running', queuedCount: 0, updatedAt: '' }],
  [{ sessionId: 's', question, createdAt: '' }]
)[0]!.questionExcerpt ?? '';

const marked = [
  '**password**: DEMO_VALUE', '**password:** DEMO_VALUE', '__password__: DEMO_VALUE', '*password*: DEMO_VALUE',
  '***password***: DEMO_VALUE', '~~password~~ = DEMO_VALUE', '`password`: DEMO_VALUE', '`**password**`: DEMO_VALUE',
  '[password](https://example.invalid/doc): DEMO_VALUE', '<b>password</b>: DEMO_VALUE', '- [x] **API_KEY**: `DEMO_VALUE`',
  '**password**：DEMO_VALUE', 'password: **DEMO_VALUE**', '**password**:\n\nDEMO_VALUE', '## password:\n\nDEMO_VALUE'
];

describe('run summary excerpts', () => {
  it.each(marked)('does not let Markdown markers hide a credential from redaction: %j', async form => {
    for (const excerpt of [await answerExcerpt(`${form} 已写入配置。`), askExcerpt(`${form} 可以吗？`)]) expect(excerpt).not.toContain('DEMO_VALUE');
  });

  it('removes a known secret even when its own characters look like Markdown', async () => {
    rememberSecretValues({ DEMO_TOKEN: 'abcd-_efgh_-ijklmnop' });
    for (const excerpt of [await answerExcerpt('值是 abcd-_efgh_-ijklmnop 。'), askExcerpt('用 abcd-_efgh_-ijklmnop 吗？')]) {
      expect(excerpt).not.toContain('efgh');
      expect(excerpt).toContain('[REDACTED]');
    }
  });

  it('leaves ordinary emphasis and code readable', async () => {
    expect(await answerExcerpt('**超时**已经改成 `30_s`，见 [说明](https://example.invalid/a)。')).toBe('超时已经改成 30_s，见 说明。');
  });
});
