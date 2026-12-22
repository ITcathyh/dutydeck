/**
 * 由宿主执行：`base-cli.mjs <命令> <JSON>`，环境变量 LARK_BASE_CONTEXT 是 {"identity":"owner|bot","config":{绑定配置}}。
 * 退出码：0 成功；1 确定没有写入；124 写入结果未知。
 */
import { help } from './command.mjs';
import { BaseError, parseConfig } from './config.mjs';
import { withLark } from './lark.mjs';
import { execute } from './table.mjs';

const [action, text = '{}'] = process.argv.slice(2), reads = ['help', 'check', 'fields', 'list', 'get'].includes(action);
let code = 0;
try {
  if (action === 'help') console.log(help);
  else {
    const { identity, config: raw } = JSON.parse(process.env.LARK_BASE_CONTEXT ?? '{}'), config = parseConfig(raw ?? {});
    // 比宿主的 60 秒先结束，才能说清是没有写入还是结果未知。
    const result = await withLark({ deadlineMs: 50_000 }, lark => execute(lark, config, identity, { target: config.todo, ...JSON.parse(text), action }));
    console.log(JSON.stringify(result));
  }
} catch (error) {
  // 说不清原因的写入失败按结果未知处理。
  code = error instanceof BaseError ? error.kind === 'unknown' ? 124 : 1 : reads ? 1 : 124;
  const message = error instanceof BaseError ? error.userMessage : reads ? '执行时出现意外错误。' : '执行时出现意外错误，写入结果未知。请先到表格里核对，不要直接重试。';
  console.error(code === 1 && !reads && !message.includes('没有写入') ? `${message}没有写入。` : message);
}
// 等输出写完再退出；超时的 lark-cli 可能还占着管道，不等它。
process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
