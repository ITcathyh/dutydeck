import type { NodeSummary } from '@dutydeck/shared';

export type NodeCommand =
  | { kind: 'open'; nodeId?: string; cwd?: string; agent?: string; waitForNode?: boolean; prompt?: string }
  | { kind: 'continue'; prompt: string; waitForNode?: boolean }
  | { kind: 'error'; message: string };

const option = /^--(cwd|agent)(?:=|\s+)("[^"]*"|'[^']*'|\S+)(?:\s+|$)/;
const flag = /^--wait(?:\s+|$)/;
const separator = /^--(?:\s+|$)/;
const error = (message: string): NodeCommand => ({ kind: 'error', message });

/**
 * `/node` 后面的内容。写了机器、目录、Agent 和任务就直接派，缺的由卡片补；
 * 机器名写错时报错，不把它当成任务内容交出去。
 */
export function parseNodeCommand(argsText: string, machines: Array<Pick<NodeSummary, 'id' | 'name'>>): NodeCommand {
  let rest = argsText.trim();
  const startsWith = (name: string) => rest === name || rest.startsWith(name) && /\s/.test(rest[name.length]!);
  const continuing = startsWith('continue');
  let named: typeof machines = [];
  if (continuing) rest = rest.slice('continue'.length).trim();
  else {
    named = machines.filter(machine => startsWith(machine.id));
    if (!named.length) {
      const matched = machines.filter(machine => startsWith(machine.name)), longest = Math.max(0, ...matched.map(machine => machine.name.length));
      named = matched.filter(machine => machine.name.length === longest);
    }
    if (named.length > 1) return error(`有 ${named.length} 台机器都叫「${named[0]!.name}」，请发送 /node 从列表里选，或改用机器编号。`);
    if (named[0]) rest = rest.slice(startsWith(named[0].id) ? named[0].id.length : named[0].name.length).trim();
  }
  const options: { cwd?: string; agent?: string; waitForNode?: boolean } = {};
  let separated = false;
  for (;;) {
    const matched = option.exec(rest);
    if (matched && !continuing) { options[matched[1] as 'cwd' | 'agent'] = matched[2]!.replace(/^(["'])(.*)\1$/s, '$2'); rest = rest.slice(matched[0].length); continue; }
    if (flag.test(rest)) { options.waitForNode = true; rest = rest.replace(flag, ''); continue; }
    if (separator.test(rest)) { separated = true; rest = rest.replace(separator, ''); break; }
    if (/^--[a-z]/.test(rest)) return error(`不认识或没有写完整的参数「${rest.split(/\s/)[0]}」。用法：/node <机器> [--cwd 目录] [--agent Agent] [--wait] -- <任务>`);
    break;
  }
  const prompt = rest.trim();
  if (continuing) return prompt ? { kind: 'continue', prompt, ...(options.waitForNode ? { waitForNode: true } : {}) } : error('请写上要继续交代的内容：/node continue <要求>');
  if (!named[0] && !separated) {
    const head = /^([\s\S]*?)\s--(?:\s|$)/.exec(prompt)?.[1];
    if (head !== undefined) return error(`没有找到机器「${head.split(/\s--/)[0]}」。发送 /node 查看机器列表；如果整句都是任务内容，请写成 /node -- <任务>。`);
  }
  if (!named[0] && (options.cwd || options.agent)) return error('写了目录或 Agent 时也要写明机器：/node <机器> --cwd <目录> -- <任务>');
  return { kind: 'open', ...(named[0] ? { nodeId: named[0].id } : {}), ...options, ...(prompt ? { prompt } : {}) };
}
