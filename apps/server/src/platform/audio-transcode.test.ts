import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ffmpegAvailable, transcodeToPcm16k } from './audio-transcode.js';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

/** 假 ffmpeg：把参数和输入文件记下来，再执行给定的脚本。 */
async function fake(body: string) {
  const bin = await mkdtemp(join(tmpdir(), 'dutydeck-fake-ffmpeg-'));
  directories.push(bin);
  await writeFile(join(bin, 'ffmpeg'), `#!/bin/sh
echo "$*" > "${bin}/args"
env > "${bin}/env"
for a; do case "$a" in */input) echo "$a" > "${bin}/input"; stat -c %a "$a" > "${bin}/mode"; cp "$a" "${bin}/copy";; esac; done
${body}
`);
  await chmod(join(bin, 'ffmpeg'), 0o755);
  const read = async (name: string) => (await readFile(join(bin, name), 'utf8')).trim();
  return { env: { PATH: `${bin}:${process.env.PATH}`, LARK_APP_SECRET: 'must-not-leak' }, read };
}
const audio = new Uint8Array([1, 2, 3]);

describe('transcodeToPcm16k', () => {
  it('以 0600 临时文件喂给 ffmpeg，限定本地协议和音频格式，结束后删除', async () => {
    const { env, read } = await fake('printf abcd');
    await expect(transcodeToPcm16k(audio, { env, maxSeconds: 60 })).resolves.toEqual(Buffer.from('abcd'));
    expect(await read('mode')).toBe('600');
    expect(await read('args')).toContain('-protocol_whitelist file -format_whitelist ogg,mp3,wav,amr,aac,mov,matroska -i ');
    expect(await read('args')).toContain('-ac 1 -ar 16000 -t 61 -f s16le pipe:1');
    expect(await read('env')).not.toContain('must-not-leak');
    expect(existsSync(dirname(await read('input')))).toBe(false);
  });

  it.each([
    ['损坏的音频', 'exit 1', 'invalid', {}],
    ['没有任何输出', 'true', 'invalid', {}],
    ['超时', 'exec sleep 30', 'timeout', { timeoutMs: 300 }],
    ['输出超过时长上限', 'exec cat /dev/zero', 'too_long', { maxSeconds: 1 }]
  ])('%s时报错并清理临时文件', async (_name, body, reason, options) => {
    const { env, read } = await fake(body);
    await expect(transcodeToPcm16k(audio, { env, maxSeconds: 60, ...options })).rejects.toMatchObject({ reason });
    expect(existsSync(dirname(await read('input')))).toBe(false);
  });

  it('没有安装 ffmpeg', async () => {
    const env = { PATH: '/nonexistent' };
    expect(ffmpegAvailable(env)).toBe(false);
    await expect(transcodeToPcm16k(audio, { env, maxSeconds: 60 })).rejects.toMatchObject({ reason: 'ffmpeg_missing' });
  });

  it('取消时终止子进程', async () => {
    const { env } = await fake('exec sleep 30');
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled')), 200);
    await expect(transcodeToPcm16k(audio, { env, maxSeconds: 60, signal: controller.signal })).rejects.toThrow('cancelled');
  });
});
