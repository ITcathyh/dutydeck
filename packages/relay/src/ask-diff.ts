import { createHash } from 'node:crypto';
import { relayMessageMaxLength, RelayError, type RelayAskRecord } from './types.js';

/** Read-only unified diff metadata. Names are display text, never filesystem inputs. */
export function relayDiffSummary(diff: unknown) {
  const invalid = () => new RelayError('RELAY_INVALID_DIFF', '需要可分享的 UTF-8 统一差异文本，不支持二进制或不完整的文件差异。', 400);
  if (typeof diff !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]|\r(?!\n)|^(?:GIT binary patch|Binary files )/mu.test(diff)) throw invalid();
  if (diff.length > relayMessageMaxLength) throw new RelayError('RELAY_INVALID_DIFF', '差异超过 32000 字符上限。', 413);
  const lines = diff.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const files: string[] = [];
  let added = 0, removed = 0, before = 0, after = 0, changesAtHeader = 0;
  let canMarkEof = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (canMarkEof && line === '\\ No newline at end of file') { canMarkEof = false; continue; }
    canMarkEof = false;
    if (before || after) {
      if (line.startsWith('+')) { added++; after--; }
      else if (line.startsWith('-')) { removed++; before--; }
      else if (line.startsWith(' ')) { before--; after--; }
      else throw invalid();
      if (before < 0 || after < 0) throw invalid();
      canMarkEof = true;
    } else if (line.startsWith('diff --git ') || line.startsWith('--- ')) {
      if (files.length && changesAtHeader === added + removed) throw invalid();
      changesAtHeader = added + removed;
      // A git preamble belongs to exactly one complete textual patch. Never skip standalone mode/rename/copy blocks.
      const git = line.startsWith('diff --git ') ? lines[i++] : undefined;
      const mode = git && /^(?:new file|deleted file) mode [0-7]{6}$/.test(lines[i] ?? '') ? lines[i++] : undefined;
      if (git && /^index [a-f0-9]+\.\.[a-f0-9]+(?: [0-7]{6})?$/.test(lines[i] ?? '')) i++;
      if (!lines[i]?.startsWith('--- ') || !lines[i + 1]?.startsWith('+++ ') || !lines[i + 2]?.startsWith('@@ ')) throw invalid();
      const oldName = lines[i]!.slice(4).split('\t')[0]!;
      const name = lines[++i]!.slice(4).split('\t')[0]!;
      const path = name === '/dev/null' ? oldName.replace(/^a\//, '') : name.replace(/^b\//, '');
      if (!path.trim() || !oldName.trim() || oldName === '/dev/null' && name === '/dev/null'
        || oldName !== '/dev/null' && oldName.replace(/^a\//, '') !== path
        || git && git !== `diff --git a/${path} b/${path}`
        || mode && (mode.startsWith('new') ? oldName : name) !== '/dev/null'
        || files.includes(path)) throw invalid();
      files.push(path);
    } else if (line.startsWith('@@ ') && files.length) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) throw invalid();
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
      if (!before && !after) throw invalid();
    } else throw invalid();
  }
  if (before || after || !files.length || changesAtHeader === added + removed) throw invalid();
  return { files, added, removed };
}

export function relayDiffDigest(record: RelayAskRecord) {
  if (record.diff === undefined) return undefined;
  return createHash('sha256').update(JSON.stringify([record.id, record.sessionId, record.taskId, record.attemptId,
    record.requestId, record.supersedes, record.question, record.questionBody, record.choices, record.multiple, record.diff])).digest('hex');
}
