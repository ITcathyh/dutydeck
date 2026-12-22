// Records the credentials each turn hands to an Agent, then holds the turn open until the test releases it.
import readline from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const directory = process.env.turn_agent_dir;
let count = 0;
readline.createInterface({ input: process.stdin }).on('line', async line => {
  let input; try { input = JSON.parse(line); } catch { return; }
  const prompt = input.prompt ?? '';
  const index = ++count;
  writeFileSync(join(directory, `turn-${process.pid}-${index}.json`), JSON.stringify({ prompt, turn: prompt.match(/agent --turn ([A-Za-z0-9_-]+)/)?.[1],
    env: { dutydeck_group_tools_url: process.env.dutydeck_group_tools_url, dutydeck_group_tools_token: process.env.dutydeck_group_tools_token } }));
  while (!existsSync(join(directory, `release-${process.pid}-${index}`))) await new Promise(resolve => setTimeout(resolve, 20));
  process.stdout.write(JSON.stringify({ type: 'text', text: 'done' }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'completed', stopReason: 'end_turn' }) + '\n');
});
