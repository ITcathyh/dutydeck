import { describe, expect, it } from 'vitest';
import { relayDiffSummary } from './ask-diff.js';

describe('relay diff preview', () => {
  const change = 'diff --git a/a b/a\nindex 1d2e3f4..ab12345 100644\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';
  const add = 'diff --git a/b b/b\nnew file mode 100644\nindex 0000000..f6ac123\n--- /dev/null\n+++ b/b\n@@ -0,0 +1 @@\n+body\n';
  const remove = 'diff --git a/c b/c\ndeleted file mode 100644\nindex f6ac123..0000000\n--- a/c\n+++ /dev/null\n@@ -1 +0,0 @@\n-body\n';
  it('counts each complete textual patch and its lines', () => {
    expect(relayDiffSummary(change + add + remove)).toEqual({ files: ['a', 'b', 'c'], added: 2, removed: 2 });
    expect(relayDiffSummary('--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file')).toEqual({ files: ['a'], added: 1, removed: 1 });
  });
  it.each([
    'diff --git a/b b/b\nold mode 100644\nnew mode 100755\ndiff --git a/c b/d\nsimilarity index 100%\nrename from c\nrename to d\n',
    'diff --git a/c b/d\nsimilarity index 100%\nrename from c\nrename to d\n',
    'diff --git a/b b/b\n', 'diff --git ', 'index 0000000..1234567\n', '--- a/b\n+++ b/b\n',
    add.replace('a/b b/b', 'a/c b/c'), add.replace('new file', 'deleted file'), add.replace('+body\n', ''),
    '--- a/b\n+++ b/b\n@@ -1 +1 @@\n unchanged\n'
  ])('rejects unverified or incomplete trailing changes %#', tail => {
    expect(() => relayDiffSummary(change + tail)).toThrow(expect.objectContaining({ code: 'RELAY_INVALID_DIFF' }));
  });
});
