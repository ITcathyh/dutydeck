import { createHash } from 'node:crypto';
import { relayMessageMaxLength, RelayError, type RelayAskRecord } from './types.js';

/** Read-only unified diff metadata. Names are display text, never filesystem inputs. */
export function relayDiffSummary(diff: unknown) {
  const invalid = () => new RelayError('RELAY_INVALID_DIFF', '需要可分享的 UTF-8 统一差异文本，不支持二进制或不完整的文件差异。', 400);
  if (typeof diff !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]|\r(?!\n)|^(?:GIT binary patch|Binary files )/mu.test(diff)) throw invalid();
  if (diff.length > relayMessageMaxLength) throw new RelayError('RELAY_INVALID_DIFF', '差异超过 32000 字符上限。', 413);
  const lines = diff.split(/\r?\n/);
  const files: string[] = [];
  let added = 0, removed = 0, before = 0, after = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === '\\ No newline at end of file') continue;
    if (before || after) {
      if (line.startsWith('+')) { added++; after--; }
      else if (line.startsWith('-')) { removed++; before--; }
      else if (line.startsWith(' ')) { before--; after--; }
      else throw invalid();
      if (before < 0 || after < 0) throw invalid();
    } else if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      const oldName = line.slice(4).split('\t')[0]!;
      const name = lines[++i]!.slice(4).split('\t')[0]!;
      if (!oldName || !name || !lines[i + 1]?.startsWith('@@ ')) throw invalid();
      files.push((name === '/dev/null' ? oldName : name).replace(/^[ab]\//, ''));
    } else if (line.startsWith('@@ ') && files.length) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) throw invalid();
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
    } else if (line && !/^(?:diff --git |index |(?:new file|deleted file|old|new) mode |(?:rename|copy) (?:from|to) |similarity index )/.test(line)) throw invalid();
  }
  if (before || after || !files.length || !(added + removed)) throw invalid();
  return { files, added, removed };
}

export function relayDiffDigest(record: RelayAskRecord) {
  if (record.diff === undefined) return undefined;
  return createHash('sha256').update(JSON.stringify([record.id, record.sessionId, record.taskId, record.attemptId,
    record.requestId, record.supersedes, record.question, record.questionBody, record.choices, record.multiple, record.diff])).digest('hex');
}
