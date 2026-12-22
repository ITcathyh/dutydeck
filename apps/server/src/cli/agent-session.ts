/**
 * 当前命令是不是在 Agent 会话的 shell 里运行；看宿主注入的会话标记，和 `dutydeck restart` 排除自己那一轮用的是同一个。
 * 只防误用和直接尝试：同一系统用户的命令可以清掉环境变量，不能当成权限边界。
 */
export const insideAgentSession = (env: NodeJS.ProcessEnv = process.env): boolean =>
  Boolean(env.dutydeck_session_id?.trim() || env.dutydeck_group_tools_token?.trim());
