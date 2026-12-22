/**
 * 飞书内置聊天命令的名字与别名（`lark/commands.ts` 的 `larkCommandRegistry`）。
 * 插件目录校验只需要名字，放静态表免得插件模块依赖飞书模块；`reserved-commands.test.ts` 守住两份一致。
 */
export const larkBuiltinCommandNames: readonly string[] = [
  'work', 'schedule', 'ci', 'pr', 'tasks', 'answer', 'approve', 'reject', 'remember', 'memory', 'forget', 'help', 'repair',
  'status', 'btw', 'cancel', 'stop', 'retry', 'new', 'resume', 'fork', 'model', 'effort', 'rename', 'agents', 'queue', 'steer',
  'plan', 'grant', 'revoke', 'node',
];
