import { checkCommand, resolveBaseCommand } from './command.mjs';
import { BaseError, connectionFor, parseConfig, resourceOf, targetOf } from './config.mjs';
import { withLark } from './lark.mjs';
import { countSignals, getTodo, listTodos, plain } from './table.mjs';

const usable = binding => { try { return parseConfig(binding.config); } catch (error) { if (error instanceof BaseError) return undefined; throw error; } };
const reading = ({ binding, signal }, work) => {
  const config = parseConfig(binding.config);
  // 宿主给 30 秒；分组执行，超时能连同 lark-cli 启动的程序一起结束。
  return withLark({ signal, deadlineMs: 28_000, group: true }, lark => work(lark, config));
};

export default function register(api) {
  api.registerCredentialProvider({
    id: 'base',
    async resolveCommand({ binding, args }) {
      const config = usable(binding);
      // 配置有问题时改为执行只读检查，由它说明是哪一项；原来的命令不执行。
      return config ? resolveBaseCommand(args, config) : checkCommand;
    },
    /** 不交出任何凭据：命令自己通过 lark-cli 使用本机登录，这里只告诉它用哪一个。 */
    async issue({ binding, identity, signal }) {
      if (identity !== 'bot' && identity !== 'owner') throw new Error('LARK_BASE_IDENTITY_UNSUPPORTED');
      const config = usable(binding);
      if (config && identity === 'owner' && !await withLark({ signal, deadlineMs: 18_000, group: true }, lark => lark.loggedIn(connectionFor(config, 'owner')))) return { status: 'authorization_required' };
      return { status: 'issued', env: { LARK_BASE_CONTEXT: JSON.stringify({ identity, config: binding.config }) } };
    }
  });

  api.registerFollowupProvider({
    id: 'todos',
    displayName: '飞书多维表格',
    list: input => reading(input, (lark, config) => listTodos(lark, config, input.closedSince)),
    get: input => reading(input, (lark, config) => getTodo(lark, config, input.id)),
    signals: input => reading(input, async (lark, config) => ({ signals: await countSignals(lark, config, input.since) })),
    target: targetOf,
    dataset: config => resourceOf(parseConfig(config).todo),
    // 不声明 recordsRequester：有没有「提出人」字段由每份配置决定，宿主统一写进说明。
    write: {
      credentialProvider: 'base',
      command: (change, binding) => {
        const { fields } = parseConfig(binding.config);
        if (!fields.description) throw new BaseError('配置 description_field 没有填写，操作说明和提出人没有地方记录。');
        if (change.ownerRequired && !fields.owner) throw new BaseError('配置 owner_field 没有填写，负责人没有地方记录。');
        return ['base', 'followup', '--change', JSON.stringify(change)];
      },
      title: plain,
      created: output => JSON.parse(output),
      // base-cli 的错误输出只有一句给人看的说明，不含凭据和记录内容。
      notice: ({ exitCode, stdout, stderr }) => {
        if (exitCode) return stderr.trim().split('\n').at(-1);
        const { warnings } = JSON.parse(stdout);
        return warnings.length ? `${warnings.join('；')}。` : undefined;
      }
    }
  });
}
