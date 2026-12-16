import type { PermissionRequestData } from './session-model.js';
import { redactCredentialText } from './credential-redaction.js';

/** Text past the display limit that still goes through redaction, so a credential crossing the limit keeps its context. */
const redactionMargin = 4096;
const credentialKey = /token|secret|password|passwd|api[_-]?key|authorization|cookie/i;
const space = /\s/;
const valueStop = /[\s;&]/;

/**
 * Redact before truncating so a clipped credential cannot escape the matching rule.
 * Agent-supplied text is unbounded; only limit + margin reaches the regexes, and the run cut by that bound is hidden whole.
 */
export function permissionDisplayText(value: unknown, secrets: string[] = [], limit = 1200): string {
  return display(value, secrets, limit).text;
}

function display(value: unknown, secrets: string[], limit = 1200) {
  if (typeof value !== 'string') return { text: '', truncated: false };
  let text = value;
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  const clipped = text.length > limit + redactionMargin;
  if (clipped) {
    text = text.slice(0, limit + redactionMargin);
    let cut = text.length;
    while (cut > 0 && !space.test(text[cut - 1]!)) cut--;
    text = `${text.slice(0, cut)}[REDACTED]`;
  }
  text = redactCredentialAssignments(redactCredentialText(text, '[REDACTED]', '[REDACTED]'))
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,})\b/gi, '[REDACTED]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
  const truncated = clipped || text.length > limit;
  return { text: truncated ? `${text.slice(0, limit)}…` : text, truncated };
}

/**
 * Hides the value after any `[\w-]+` word containing a credential keyword, followed by `:`/`=` or whitespace.
 * Same matches as `([\w-]*keyword[\w-]*["']?\s*(?:[:=]\s*|\s+))("[^"\n]*"|'[^'\n]*'|[^\s;&]+)`, scanned once:
 * that regex backtracks quadratically on long words and cubically on repeated keywords.
 */
function redactCredentialAssignments(text: string) {
  const words = /[\w-]+/g;
  let shown = '', from = 0;
  for (let word = words.exec(text); word; word = words.exec(text)) {
    if (!credentialKey.test(word[0])) continue;
    const start = assignedValueStart(text, words.lastIndex);
    if (start === undefined) continue;
    shown += `${text.slice(from, start)}[REDACTED]`;
    from = words.lastIndex = assignedValueEnd(text, start);
  }
  return shown + text.slice(from);
}

function assignedValueStart(text: string, keyEnd: number) {
  const isValue = (index: number) => index < text.length && !valueStop.test(text[index]!);
  const afterQuote = text[keyEnd] === '"' || text[keyEnd] === "'" ? keyEnd + 1 : keyEnd;
  let gap = afterQuote;
  while (gap < text.length && space.test(text[gap]!)) gap++;
  if (text[gap] === ':' || text[gap] === '=') {
    let start = gap + 1;
    while (start < text.length && space.test(text[start]!)) start++;
    if (isValue(start)) return start;
  }
  return gap > afterQuote && isValue(gap) ? gap : undefined;
}

function assignedValueEnd(text: string, start: number) {
  const quote = text[start];
  if (quote === '"' || quote === "'") {
    // No quote char lies between a failed opening quote and its newline, so later scans never revisit it.
    for (let index = start + 1; index < text.length && text[index] !== '\n'; index++) if (text[index] === quote) return index + 1;
  }
  let end = start;
  while (end < text.length && !valueStop.test(text[end]!)) end++;
  return end;
}

/** 卡片与 Web 自由文本输入框的上限：飞书 input 的 max_length、Web 输入框的 maxLength 都用这个值。 */
export const freeTextInputMaxLength = 1000;
/**
 * 自由文本的绝对字节上限（UTF-8），挡住绕过输入框伪造的超大回调。
 * 最长的标准 emoji 字素约 35 字节（如带肤色的亲吻组合），1000 个仍在 64 KB 内。
 */
export const freeTextInputMaxBytes = 64 * 1024;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const utf8 = new TextEncoder();

/**
 * 服务端校验自由文本长度。飞书文档没写 input 的 max_length 按什么计数，浏览器 maxLength 按 UTF-16 码元计；
 * 按字素（用户看到的一个字符，如组合 emoji）计数是几种口径里最宽的，输入框放行的文字服务端一定不拒。
 * 字素数不限制字节，另按 UTF-8 字节封顶；先查字节，超大文本不做分段。
 */
export function freeTextInputViolation(text: string, maxLength = freeTextInputMaxLength): 'bytes' | 'length' | undefined {
  // UTF-8 字节数不少于 UTF-16 码元数，码元超限时不必编码。
  if (text.length > freeTextInputMaxBytes || utf8.encode(text).length > freeTextInputMaxBytes) return 'bytes';
  let length = 0;
  for (const _ of graphemeSegmenter.segment(text)) if (++length > maxLength) return 'length';
  return undefined;
}

/** 用户拒绝审批时附带说明的长度上限（去控制字符、去首尾空白之后按字素计），与输入框一致。 */
export const permissionRejectReasonMaxLength = freeTextInputMaxLength;

/** 「拒绝并说明」输入框提示；Web 审批卡、收件箱和飞书审批卡共用。ACP 驱动回执只有 reject_once，原因送不到 Agent。 */
export const permissionRejectReasonHint = '原因会记录在审批历史；终端模式的 Agent 会收到原因，ACP 模式的 Agent 只知道被拒绝。';

/** 去掉控制字符（保留换行与制表符）和首尾空白；空串返回 undefined，表示没有说明。 */
export function cleanPermissionRejectReason(value: string): string | undefined {
  return value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim() || undefined;
}

type Operation = NonNullable<PermissionRequestData['operation']>;
const resourceKinds = new Set(['read', 'edit', 'delete', 'search', 'fetch']);
const unsafeDisplay = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b\u202a-\u202e\u2066-\u2069\ufeff]/;
const displayFields = new Set(['description', 'timeout', 'timeout_ms', 'command', 'cmd', 'cwd', 'workdir', 'working_directory',
  'path', 'file_path', 'notebook_path', 'url', 'pattern', 'query']);

// Only a simple credential value may disappear. In particular, the general-purpose redactor
// can also swallow a path, a shell substitution or the rest of an unquoted HTTP header.
function credentialsOnly(raw: string, shown: string) {
  if (/[\r\n\u2028\u2029]/.test(raw)) return false;
  const masked = raw.replace(/(^|[ \t])((?:--?(?:(?:api|access|secret|private)[_-]?key|(?:access[_-]?|auth[_-]?)?token|secret|password|passwd|pwd)(?:=|[ \t]+)|(?:[a-z0-9]+_)*(?:token|api[_-]?key|secret|password|passwd|pwd)=))(?:"[\w][\w.+~=-]*"|'[\w][\w.+~=-]*'|[\w][\w.+~=-]*)(?=[ \t;&]|$)/gi,
    '$1$2[REDACTED]');
  return masked !== raw && masked === shown;
}

/** Called at the native boundary while originals are still available. Never persist the originals. */
export function permissionOperation(source: Operation['source'], rawKind: unknown, input: unknown, secrets: string[], locations?: unknown, hookCwd?: unknown): Operation {
  const object = input && typeof input === 'object' && !Array.isArray(input);
  const fields = object ? input as Record<string, unknown> : {};
  const paths = Array.isArray(locations) ? locations.map(location => location?.path) : [];
  const cwdValues = [hookCwd, fields.cwd, fields.workdir, fields.working_directory].filter(v => v !== undefined);
  const targets = [fields.path, fields.file_path, fields.notebook_path, fields.url, fields.pattern, fields.query, ...paths].filter(v => v !== undefined);
  const commandValue = 'command' in fields ? fields.command : fields.cmd;
  const cwd = display(cwdValues[0], secrets);
  const resource = display(targets[0], secrets);
  const command = display(commandValue, secrets);
  const kind = display(rawKind, secrets, 40);
  const exact = !!command.text && commandValue === command.text;
  const operation: Operation = { source, ...(kind.text ? { kind: kind.text } : {}), ...(cwd.text ? { cwd: cwd.text } : {}),
    ...(resource.text ? { resource: resource.text, ...(paths.length > 1 ? { resourceCount: paths.length } : {}) } : {}),
    ...(command.text ? { command: command.text, ...(exact ? { commandExact: true } : {}) } : {}) };
  const disclosed = (): Operation['disclosure'] => {
    if ([kind, cwd, resource, command].some(v => v.truncated)) return 'truncated';
    if (input != null && !object || locations != null && !Array.isArray(locations) || paths.some(v => !v)
      || new Set(cwdValues).size > 1 || new Set(targets).size > 1 || paths.length > 1
      || Object.keys(fields).some(key => !displayFields.has(key) && !(fields[key] === false && ['run_in_background', 'dangerouslyDisableSandbox'].includes(key)))
      || 'command' in fields && 'cmd' in fields
      || [fields.timeout, fields.timeout_ms].some(value => value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0))
      || commandValue !== undefined && typeof commandValue !== 'string') return 'unsupported';
    if (cwdValues.length && (!cwd.text || cwd.text !== cwdValues[0]) || targets.length && (!resource.text || resource.text !== targets[0])
      || rawKind != null && kind.text !== rawKind || [kind, cwd, resource, command].some(v => unsafeDisplay.test(v.text))
      || [cwdValues[0], targets[0], commandValue].some(v => typeof v === 'string' && v.includes('[REDACTED]'))) return 'hidden';
    if (commandValue !== undefined) {
      if (kind.text && kind.text !== 'execute') return 'unsupported';
      if (!command.text) return 'missing';
      if (exact) return 'complete';
      return credentialsOnly(commandValue as string, command.text) ? 'credentials' : 'hidden';
    }
    return resource.text && resourceKinds.has(kind.text) ? 'complete' : 'missing';
  };
  operation.disclosure = disclosed();
  return operation;
}

export const permissionDisclosureNotice = '操作或范围未完整展示，不能批准。请拒绝后让 Agent 拆分或补全请求。';

export function canApproveOperation(operation: PermissionRequestData['operation']): boolean {
  if (!operation || !['acp_tool_call', 'claude_permission_hook'].includes(operation.source)
    || !['complete', 'credentials'].includes(operation.disclosure ?? '') || (operation.resourceCount ?? 1) > 1) return false;
  const { command, kind, resource, cwd } = operation;
  if ([command, kind, resource, cwd].some(value => value !== undefined && (!value || unsafeDisplay.test(value) || value !== permissionDisplayText(value)))) return false;
  if ([kind, resource, cwd].some(value => value?.includes('[REDACTED]'))) return false;
  if (!command) return operation.disclosure === 'complete' && !!resource && resourceKinds.has(kind ?? '');
  return (!kind || kind === 'execute') && (operation.disclosure === 'credentials'
    ? !operation.commandExact && credentialsOnly(command.replaceAll('[REDACTED]', 'credential'), command) : operation.commandExact === true && !command.includes('[REDACTED]'));
}

export function permissionDetails(operation: PermissionRequestData['operation']) {
  return [
    ...(operation?.kind ? [`操作：${permissionDisplayText(operation.kind)}`] : []),
    ...(operation?.cwd ? [`目录：${permissionDisplayText(operation.cwd)}`] : []),
    ...(operation?.resource ? [`资源：${permissionDisplayText(operation.resource)}`] : []),
    ...(operation?.command ? [`命令（已脱敏）：${permissionDisplayText(operation.command)}`] : []),
    ...(!canApproveOperation(operation) ? [permissionDisclosureNotice] : [])
  ].join('\n');
}
