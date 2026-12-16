import { asRecord } from '@dutydeck/shared';
import type { LarkServiceError } from '../api/client.js';

export const larkPermissionNextStep = '请让管理员在飞书开放平台开通权限并发布应用版本，然后重试。';

export const larkHistoryRepair = '请机器人管理员核对权限后使用现有的 /repair 确认入口，再重试原来的读取。';

const scopeName = /^[a-z][a-z0-9_.-]*(?::[a-z][a-z0-9_.-]*)+$/;

export function diagnoseLarkHistoryError(error: LarkServiceError) {
  const code = error.upstreamCode;
  const status = Number(error.details?.upstreamHttpStatus ?? error.statusCode);
  if (code === 230002) return { reason: 'bot_not_in_chat', message: '历史读取被拒，机器人不在目标群聊。请核对群成员后重试原来的读取。' } as const;
  if ([230011, 230019, 230050, 230110, 99992354].includes(code) || error.code === 'LARK_MESSAGE_NOT_FOUND') {
    return { reason: 'message_unavailable', message: '历史读取失败，目标消息或话题已不可用或对机器人不可见。请核对原消息或话题。' } as const;
  }
  if (code === 230013) return { reason: 'message_unavailable', message: '历史读取被拒，目标用户不在机器人可用范围内。请核对应用的可用范围。' } as const;
  if ([20002, 20013, 99991543, 99991661, 99991663, 99991664, 99991665, 99991668, 99991671, 99991677].includes(code) || status === 401) {
    return { reason: 'credentials', message: '历史读取失败，飞书未接受机器人凭据。请管理员核对当前机器人的凭据和连接后重试。' } as const;
  }
  if ([230020, 99991400].includes(code) || [408, 429].includes(status)
    || ['LARK_NETWORK_ERROR', 'LARK_CIRCUIT_OPEN', 'LARK_REQUEST_BUDGET_EXHAUSTED'].includes(error.code)) {
    return { reason: 'temporary_failure', message: '暂时无法读取历史，请稍后重试原来的读取。' } as const;
  }
  if (code === 99991679) return { reason: 'access_denied', message: '历史读取被拒，飞书要求核对用户授权。请核对后重试原来的读取。' } as const;

  const violations: unknown = error.details?.permissionViolations;
  const requiredScopes = Array.isArray(violations) ? [...new Set(violations.flatMap(value => {
    const { type, subject } = asRecord(value);
    // Some older responses only carry the scope subject.
    return (type === 'action_scope_required' || type === undefined) && typeof subject === 'string' && scopeName.test(subject) ? [subject] : [];
  }))] : [];
  if (requiredScopes.length || code === 99991672) {
    // Older responses may only include the scope list in the canonical 99991672 message.
    const legacy = !requiredScopes.length && !Array.isArray(violations)
      ? /\b(?:one of the following scopes is required|required scopes?)\s*:\s*\[([^\]]+)\]/i.exec(error.message)?.[1]
      : undefined;
    if (legacy) requiredScopes.push(...new Set(legacy.split(',').map(scope => scope.trim()).filter(scope => scopeName.test(scope))));
    const subject = requiredScopes.length === 1 ? `缺少飞书应用权限 ${requiredScopes[0]}`
      : requiredScopes.length ? `需要以下飞书应用权限之一（请核对接口要求）：${requiredScopes.join('、')}` : '缺少飞书应用权限，具体权限待核对';
    return { reason: 'app_scope_missing', requiredScopes, message: `历史读取被拒，${subject}。${larkHistoryRepair}` } as const;
  }
  if (status === 403 || [230027, 99991676].includes(code) || Array.isArray(violations)
    || /permission|forbidden|access denied|权限|无权/i.test(error.message)) {
    return { reason: 'access_denied', message: '历史读取被拒，原因待核对。请核对原会话的访问权限后重试。' } as const;
  }
  if (status >= 500 && !Number.isFinite(code)) return { reason: 'temporary_failure', message: '暂时无法读取历史，请稍后重试原来的读取。' } as const;
}

export function isLarkPermissionError(error: LarkServiceError) {
  const upstreamCode = Number(error.details?.upstreamCode);
  return Boolean(error.statusCode === 403 || error.details?.consoleUrl || error.details?.permissionViolations
    || [99991661, 99991663, 99991668, 99991672, 99991679].includes(upstreamCode)
    || /permission|forbidden|access denied|权限|无权/i.test(error.message));
}
