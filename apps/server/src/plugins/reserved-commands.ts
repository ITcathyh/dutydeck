/**
 * 飞书内置聊天命令的名字与别名（`lark/commands.ts` 的 `larkCommandRegistry`）。
 * 插件目录校验只需要名字，放静态表免得插件模块依赖飞书模块；`reserved-commands.test.ts` 守住两份一致。
 */
export const larkBuiltinCommandNames: readonly string[] = [
  'work', 'schedule', 'ci', 'pr', 'tasks', 'answer', 'approve', 'reject', 'remember', 'memory', 'forget', 'help', 'repair',
  'status', 'mute', 'unmute', 'btw', 'cancel', 'stop', 'retry', 'new', 'resume', 'fork', 'model', 'effort', 'rename', 'agents', 'queue', 'steer',
  'plan', 'grant', 'revoke', 'node',
];

/** 后来才加的内置命令：升级前已启用的插件可能有同名命令，插件照常加载，只能用 `/插件名:命令` 调用，短名归内置命令。 */
export const lateBuiltinCommandNames: readonly string[] = ['btw', 'mute', 'unmute', 'node'];
