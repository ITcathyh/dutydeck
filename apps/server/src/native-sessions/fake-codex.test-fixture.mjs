// Synthetic Codex rollout and history dialect. No model or network calls.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.CODEX_HOME, args = process.argv.slice(2), sid = args.at(-1), rollout = process.env.FIXTURE_ROLLOUT;
appendFileSync(join(home, 'launches.jsonl'), JSON.stringify({ args, pid: process.pid }) + '\n');
const idle = () => process.stdout.write('\x1b[2J\x1b[H› \r\n\r\n  gpt-test · 100% left');
const append = payload => appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
idle();
let buffer = '', turn = 0;
process.stdin.on('data', data => {
  buffer += data.toString();
  for (let end = buffer.search(/[\r\n]/); end >= 0; end = buffer.search(/[\r\n]/)) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    let prompt; try { prompt = JSON.parse(line).prompt; } catch { continue; }
    const turn_id = `dutydeck-turn-${process.pid}-${++turn}`;
    process.stdout.write('\x1b[2J\x1b[HWorking (1s • esc to interrupt)');
    append({ type: 'task_started', turn_id });
    append({ type: 'user_message', turn_id, message: prompt });
    appendFileSync(join(home, 'history.jsonl'), JSON.stringify({ session_id: sid, ts: Math.floor(Date.now() / 1000), text: prompt }) + '\n');
    append({ type: 'task_complete', turn_id, last_agent_message: 'ANSWER:' + prompt.split('\n').at(-1) });
    setTimeout(idle, 50);
  }
});
