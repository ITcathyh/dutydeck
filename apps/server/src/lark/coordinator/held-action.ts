
/**
 * 处理停下的那一轮没成功时给点击人的中文回执（不回显运行时的英文错误）：没生效，卡面不变，这一轮还在等人处理。
 * noticeSent：话题里已有结果未知提醒卡；它的按钮只在 Agent 状态认不出时先停掉 Agent，Agent 明确在忙时同样拒绝。
 */
export function larkHeldActionFailure(action: string, error: unknown, noticeSent: boolean) {
  const code = (error as { code?: unknown } | undefined)?.code;
  const admin = '一直不行的话请管理员用 `dutydeck recovery` 核对。';
  if (code === 'RECOVERY_EXECUTION_ACTIVE') return `没能${action}：Agent 可能还在执行。请等它停下后再点${noticeSent ? '；如果它一直没反应，可以用下方提醒卡处理（Agent 状态认不出时会先停掉它）' : ''}。`;
  if (code === 'DRIVER_STOP_UNVERIFIED') return `没能${action}：没能确认 Agent 进程已经退出，这个会话暂时不能接新消息。后台会定时复核，确认退出后自动恢复，之后再点一次即可。`;
  if (code === 'SESSION_RESOURCE_BLOCKED' || code === 'RESOURCE_OBSERVATION_CONFLICT' || code === 'RESOURCE_OBSERVATION_REQUIRED') {
    return `没能${action}：上一轮的执行进程还没确认停止，现在处理可能和它同时进行。请稍后再试；${admin}`;
  }
  return `没能${action}，这一轮还在等你处理。请稍后再试；${admin}`;
}

/** 与 `dutydeck recovery` 同一个身份：重投前把旧一轮记为结果未知是安装者级的账本决定。 */
export const larkRecoveryOwner = { kind: 'installation_owner', id: 'installation_owner' } as const;
