import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnvironment } from '@dutydeck/shared/child-environment';

/** 16 kHz、单声道、16 位。 */
export const pcmBytesPerSecond = 32_000;

export type AudioTranscodeFailure = 'ffmpeg_missing' | 'timeout' | 'too_long' | 'invalid';
export class AudioTranscodeError extends Error {
  constructor(readonly reason: AudioTranscodeFailure) { super(`audio transcode failed: ${reason}`); this.name = 'AudioTranscodeError'; }
}

export function ffmpegAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return spawnSync('ffmpeg', ['-version'], { env: childEnvironment(env), stdio: 'ignore', timeout: 5_000 }).status === 0;
}

/**
 * 把一段来历不明的音频转成裸 PCM。输入内容可能是播放列表之类能让 ffmpeg 读别的文件或联网的格式，
 * 所以只放行音频容器和本地协议。输出走管道，超过时长即终止；输入临时文件用完即删。
 */
export async function transcodeToPcm16k(audio: Uint8Array, options: { env?: NodeJS.ProcessEnv; maxSeconds: number; timeoutMs?: number; signal?: AbortSignal }): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-voice-'));
  try {
    const input = join(directory, 'input');
    await writeFile(input, audio, { mode: 0o600, flag: 'wx' });
    options.signal?.throwIfAborted();
    const maxBytes = Math.floor(options.maxSeconds * pcmBytesPerSecond);
    return await new Promise<Buffer>((resolve, reject) => {
      const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error',
        '-protocol_whitelist', 'file', '-format_whitelist', 'ogg,mp3,wav,amr,aac,mov,matroska',
        '-i', input, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-t', String(options.maxSeconds + 1), '-f', 's16le', 'pipe:1'],
      { env: childEnvironment(options.env ?? process.env), cwd: directory, stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: unknown;
      const stop = (reason: unknown) => { failure ??= reason; child.kill('SIGKILL'); };
      const timer = setTimeout(() => stop(new AudioTranscodeError('timeout')), options.timeoutMs ?? 20_000);
      const abort = () => stop(options.signal!.reason);
      options.signal?.addEventListener('abort', abort, { once: true });
      child.stdout!.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) stop(new AudioTranscodeError('too_long'));
        else chunks.push(chunk);
      });
      child.on('error', error => { failure ??= new AudioTranscodeError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ffmpeg_missing' : 'invalid'); });
      // close 在进程退出且管道读完后触发（启动失败时也会），此后删临时目录不会和子进程抢。
      child.on('close', code => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (failure) reject(failure);
        else if (code !== 0 || !size) reject(new AudioTranscodeError('invalid'));
        else resolve(Buffer.concat(chunks));
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
