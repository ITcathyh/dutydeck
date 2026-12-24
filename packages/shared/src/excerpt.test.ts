import { describe, expect, it } from 'vitest';
import { clipExcerpt, redactedExcerptLine } from './excerpt.js';

const excerpt = (text: string) => clipExcerpt(redactedExcerptLine(text) ?? '');

describe('redactedExcerptLine + clipExcerpt', () => {
  it('skips a leading code block, including its blank and pipe lines', () => {
    expect(excerpt('```ts\nconst a = 1;\n\n| not a table |\n```\n\n登录超时已经修复，重试三次后放弃。\n')).toBe('登录超时已经修复，重试三次后放弃。');
    expect(excerpt('~~~\n```\nstill code\n~~~\nDone, the retry limit is now three.')).toBe('Done, the retry limit is now three.');
  });

  it('skips tables with and without outer pipes', () => {
    expect(excerpt('| 文件 | 改动 |\n| --- | --- |\n| a.ts | 新增 |\n\n两处改动都已通过测试。')).toBe('两处改动都已通过测试。');
    expect(excerpt('file | change\n:-- | --:\na.ts | added\n\nBoth changes pass the tests.')).toBe('Both changes pass the tests.');
  });

  it('skips headings, separators, bold labels, images and indented code', () => {
    expect(excerpt('## 结论\n\n---\n**改动**：\n![截图](a.png)\n\n    npm test\n\n超时改成了 30 秒。')).toBe('超时改成了 30 秒。');
    expect(excerpt('Summary\n=======\n***\nThe cache is now keyed per session.')).toBe('The cache is now keyed per session.');
  });

  it('strips markdown but keeps identifiers', () => {
    expect(excerpt('> - [x] **已修复** `__init__` 里的 [超时](http://example.com)，见 my_var 和 _说明_')).toBe('已修复 __init__ 里的 超时，见 my_var 和 说明');
  });

  it('takes the first sentence, but not one too short to mean anything', () => {
    expect(excerpt('登录超时已经修复并通过了全部测试。另外还发现两个问题。')).toBe('登录超时已经修复并通过了全部测试。');
    expect(excerpt('好的。超时已经改成 30 秒并通过测试。后面还有细节。')).toBe('好的。超时已经改成 30 秒并通过测试。');
    expect(excerpt('Updated package.json to version 1.2.3 for the release. Next step is tagging.')).toBe('Updated package.json to version 1.2.3 for the release.');
  });

  it('truncates by characters without splitting surrogate pairs', () => {
    const result = clipExcerpt('😀'.repeat(200), 10);
    expect(Array.from(result)).toHaveLength(10);
    expect(result).toBe(`${'😀'.repeat(9)}…`);
  });

  it('returns nothing when there is no prose', () => {
    expect(redactedExcerptLine('```\nonly code\n```')).toBeUndefined();
    expect(redactedExcerptLine('## 标题\n\n---\n| a |\n|---|\n')).toBeUndefined();
    expect(redactedExcerptLine('   \n')).toBeUndefined();
  });
});
