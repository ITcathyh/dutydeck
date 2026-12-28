import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { matchingClaudeComposerBorders, shellQuote } from '@dutydeck/shared';
import { statStart } from './proc-stat.js';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

export const TMUX_CAPTURE_BUFFER_BYTES = 256 * 1024;
const MAX_FRAME_BYTES = 128 * 1024;
// Darwin's sockaddr_un is smaller than Linux's; budget bytes, not characters.
const SOCKET_PATH_BYTES = 100;
const captureRoot = () => Buffer.byteLength(join(tmpdir(), 'dutydeck-tmux-capture-XXXXXX', 'out.sock')) <= SOCKET_PATH_BYTES ? tmpdir() : '/tmp';
const start = (pid: number) => statStart(readFileSync(`/proc/${pid}/stat`, 'utf8'));

/** The pipe child always drains tmux input. A slow reader drops bytes within a
 * fixed write budget, then reports a gap before any later bytes. No output log. */
export const tmuxCaptureWriter = String.raw`
const {createConnection}=require('node:net');
const socket=createConnection(process.argv[1]);
const budget=Number(process.argv[2]);
let dropped=0,ended=false;
const deadline=setTimeout(()=>process.exit(0),5000);
process.stdin.pause();
const gap=()=>{if(!ended && dropped && socket.writableLength===0){socket.write(JSON.stringify({gap:dropped})+'\n');dropped=0;}};
socket.on('connect',()=>{clearTimeout(deadline);process.stdin.resume();});
socket.on('drain',gap);
process.stdin.on('data',chunk=>{
  gap();
  for(let at=0;at<chunk.length;at+=32768){
    const part=chunk.subarray(at,at+32768);
    const frame=JSON.stringify({data:part.toString('base64')})+'\n';
    if(dropped || socket.writableLength+Buffer.byteLength(frame)>budget)dropped+=part.length;
    else socket.write(frame);
  }
});
process.stdin.on('end',()=>{ended=true;socket.end(dropped ? JSON.stringify({gap:dropped})+'\n' : undefined);});
socket.on('error',()=>process.exit(0));
socket.on('close',()=>process.exit(0));
`;

export class TmuxCapture {
  readonly directory: string;
  readonly path: string;
  private readonly sockets = new Set<Socket>();
  private server?: Server;
  private closed = false;
  constructor(owner: string, private readonly data: (text: string) => void, private readonly gap: (bytes: number) => void) {
    this.directory = mkdtempSync(join(captureRoot(), 'dutydeck-tmux-capture-'));
    this.path = join(this.directory, 'out.sock');
    try {
      chmodSync(this.directory, 0o700);
      writeFileSync(join(this.directory, 'owner.json'), JSON.stringify({ owner, pid: process.pid, start: process.platform === 'linux' ? start(process.pid) : undefined, host: hostname() }), { mode: 0o600 });
    } catch (error) { rmSync(this.directory, { recursive: true, force: true }); throw error; }
  }
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('Tmux capture is closed')); return; }
      const fail = (error: unknown) => { this.close(); reject(error); };
      this.server = createServer(socket => {
        if (this.closed || this.sockets.size) { socket.destroy(); return; }
        this.sockets.add(socket);
        let pending = '';
        let decoder = new StringDecoder('utf8');
        socket.on('error', () => { /* Closing the capture is separate from Agent exit. */ });
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('data', chunk => {
          pending += chunk.toString('ascii');
          for (;;) {
            const newline = pending.indexOf('\n');
            if (newline < 0) break;
            if (newline > MAX_FRAME_BYTES) { socket.destroy(); this.gap(1); return; }
            const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
            try {
              const frame = JSON.parse(line);
              if (Number.isSafeInteger(frame.gap) && frame.gap > 0) { decoder = new StringDecoder('utf8'); this.gap(frame.gap); }
              else if (typeof frame.data === 'string') { const text = decoder.write(Buffer.from(frame.data, 'base64')); if (text) this.data(text); }
              else throw new Error('Invalid capture frame');
            } catch { socket.destroy(); this.gap(1); return; }
          }
          if (pending.length > MAX_FRAME_BYTES) { socket.destroy(); this.gap(1); }
        });
      });
      this.server.once('error', fail);
      try {
        this.server.listen(this.path, () => {
          try { chmodSync(this.path, 0o600); resolve(); }
          catch (error) { fail(error); }
        });
      } catch (error) { fail(error); }
    });
  }
  command(): string { return `${shellQuote(process.execPath)} -e ${shellQuote(tmuxCaptureWriter)} ${shellQuote(this.path)} ${TMUX_CAPTURE_BUFFER_BYTES}`; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server?.close();
    rmSync(this.directory, { recursive: true, force: true });
  }
}

/** Only the exact old capture referenced by this owned tmux session is eligible.
 * A PID/start identity still alive, an unknown host, or unsafe path is retained. */
export function cleanAbandonedTmuxCapture(directory: string, owner: string): void {
  try {
    if (![tmpdir(), '/tmp'].includes(dirname(directory)) || !/^dutydeck-tmux-capture-[A-Za-z0-9]+$/.test(basename(directory))) return;
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) return;
    const record = JSON.parse(readFileSync(join(directory, 'owner.json'), 'utf8'));
    if (record.owner !== owner || record.host !== hostname() || !Number.isSafeInteger(record.pid) || !record.start || process.platform !== 'linux') return;
    try { if (start(record.pid) === record.start) return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; }
    rmSync(directory, { recursive: true, force: true });
  } catch { /* An unproven stale capture is never deleted. */ }
}

/**
 * Clean a submission capture without confusing terminal padding with input.
 * -J preserves trailing spaces. Non-cursor rows therefore lose right padding;
 * the cursor row keeps the spaces before the cursor. Native coordinates
 * are in terminal cells and refer to unjoined physical rows (-N).
 */
export function cleanTmuxSubmissionCapture(partialAnsi: string, fullCapture: string, requireCursor = true, nativeCursor?: { column: number; physicalRow: string }, onCursor?: (row: number) => void): string | null {
  const rows = (capture: string) => (capture.endsWith('\n') ? capture.slice(0, -1) : capture).split('\n');
  const partialRows = rows(partialAnsi);
  const fullRows = rows(fullCapture);
  const cursorRow = partialRows.length - 1;
  if (cursorRow < 0 || cursorRow >= fullRows.length) return null;
  const ansiRow = partialRows[cursorRow]!;
  const capturedRow = fullRows[cursorRow]!;
  const cursor = /\x1b\[([0-9;]*)m (?:\x1b\[([0-9;]*)m|$)/.exec(ansiRow);
  const sgrIncludes = (parameters: string | undefined, code: number) => parameters?.split(';').includes(String(code)) ?? false;
  let beforeCursor: string;
  if (cursor && sgrIncludes(cursor[1], 7) && (cursor[2] === undefined || sgrIncludes(cursor[2], 0) || sgrIncludes(cursor[2], 27))) {
    beforeCursor = stripVTControlCharacters(ansiRow.slice(0, cursor.index));
    const afterCursor = stripVTControlCharacters(ansiRow.slice(cursor.index + cursor[0].length));
    if (!/^ *$/.test(afterCursor) || !capturedRow.startsWith(beforeCursor) || !/^ +$/.test(capturedRow.slice(beforeCursor.length))) return null;
  } else if (!requireCursor) {
    // Claude 2.1.337 draws its next-prompt suggestion in faint text to the right
    // of the cursor. A draft with the cursor moved to its start still has normal text.
    if (nativeCursor?.column !== 2 || nativeCursor.physicalRow !== capturedRow
      || !/^(?:\x1b\[39m)?❯ (?:\x1b\[2m[^\x00-\x1f\x7f]+(?:\x1b\[0m(?:\x1b\[[34]9m)* *)?| *)$/u.test(ansiRow)
      || stripVTControlCharacters(ansiRow) !== capturedRow
      || !matchingClaudeComposerBorders(fullRows[cursorRow - 1]?.trimEnd(), fullRows[cursorRow + 1]?.trimEnd())) return fullCapture;
    beforeCursor = '❯ ';
    onCursor?.(cursorRow);
  } else if (nativeCursor) {
    const { column, physicalRow } = nativeCursor;
    if (stripVTControlCharacters(ansiRow) !== capturedRow || !capturedRow.endsWith(physicalRow)
      || !/^─{8,} *$/.test(fullRows[cursorRow + 1] ?? '')) return null;
    const text = physicalRow.replace(/ +$/, '');
    // tmux 3.3 给 ⚠️、1️⃣、🏳️‍🌈 这类带变体选择符的图标只算一格，stringWidth 算两格。
    const width = stringWidth(text) > column ? stringWidth(text.replace(/.\uFE0F\u20E3?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu, '1')) : stringWidth(text);
    const spaces = column - width;
    // A fresh Claude continuation has two columns of indent but no painted cells.
    const blankContinuation = physicalRow === '' && column === 2;
    // tmux can omit unpainted trailing spaces even with -N. The visible
    // cursor still measures them; keep the reconstructed text inside the box.
    const paintedPadding = physicalRow.length - text.length;
    const maxSpaces = paintedPadding || fullRows[cursorRow + 1]!.trimEnd().length - width;
    if (!blankContinuation && (spaces < 0 || spaces > maxSpaces)) return null;
    const prefix = capturedRow.slice(0, capturedRow.length - physicalRow.length);
    beforeCursor = prefix + (blankContinuation ? '' : text + ' '.repeat(spaces));
    onCursor?.(cursorRow);
  } else {
    return null;
  }
  for (let index = 0; index < fullRows.length; index++) {
    fullRows[index] = index === cursorRow ? beforeCursor : fullRows[index]!.replace(/ +$/, '');
  }
  return fullRows.join('\n') + (fullCapture.endsWith('\n') ? '\n' : '');
}
