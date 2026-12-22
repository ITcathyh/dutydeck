import { Transform } from 'node:stream';
import { escapeRegExp } from '@dutydeck/shared';

const placeholder = Buffer.from('[REDACTED]').toString('latin1');
/** 输出被截断时，露出这么长的凭据开头就抹掉。 */
const minimumPartial = 6;

/** 凭据被放进更长文本再整体 base64（例如 HTTP Basic）时，三种字节对齐下不受前后内容影响的那一段。 */
function base64Cores(secret: Buffer): string[] {
  return [0, 1, 2].map(offset => {
    const encoded = Buffer.concat([Buffer.alloc(offset), secret]).toString('base64').replace(/=+$/, '');
    const partialEnd = (offset + secret.length) % 3 ? 1 : 0;
    return encoded.slice(Math.ceil(offset * 8 / 6), encoded.length - partialEnd);
  }).filter(core => core.length >= 8);
}

function variants(secrets: string[]): string[] {
  const all = new Set<string>();
  for (const secret of secrets) for (const value of new Set([secret, secret.trim(), ...secret.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 16)])) {
    if (value.length < 8) continue;
    all.add(value).add(encodeURIComponent(value)).add(JSON.stringify(value).slice(1, -1));
    for (const core of base64Cores(Buffer.from(value))) all.add(core).add(core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return [...all].map(value => Buffer.from(value).toString('latin1')).sort((left, right) => right.length - left.length);
}

/**
 * 从命令输出里抹掉本次注入的凭据，跨分块也能认出。按 latin1 处理以逐字节保留其余内容。
 * 只有末尾可能是凭据开头时才暂存那一小段，其余立即放行。
 */
export function createSecretRedactor(secrets: string[]) {
  const words = variants(secrets);
  const pattern = words.length ? new RegExp(words.map(escapeRegExp).join('|')) : undefined;
  let buffer = '';
  const holdFrom = () => {
    let from = -1;
    for (const word of words) for (let start = Math.max(0, buffer.length - word.length + 1); start < buffer.length && (from < 0 || start < from); start++) {
      if (buffer.charCodeAt(start) === word.charCodeAt(0) && word.startsWith(buffer.slice(start))) { from = start; break; }
    }
    return from;
  };
  const drain = (final: boolean) => {
    let output = '';
    for (;;) {
      const match = pattern?.exec(buffer);
      const hold = final ? -1 : holdFrom();
      if (hold >= 0 && (!match || hold <= match.index)) { output += buffer.slice(0, hold); buffer = buffer.slice(hold); return output; }
      if (!match) break;
      output += buffer.slice(0, match.index) + placeholder;
      buffer = buffer.slice(match.index + match[0].length);
    }
    const partial = final ? holdFrom() : -1;
    output += partial >= 0 && buffer.length - partial >= minimumPartial ? buffer.slice(0, partial) + placeholder : buffer;
    buffer = '';
    return output;
  };
  return {
    push(chunk: Buffer): Buffer { buffer += chunk.toString('latin1'); return Buffer.from(drain(false), 'latin1'); },
    end(): Buffer { return Buffer.from(drain(true), 'latin1'); }
  };
}

export function secretRedactionStream(secrets: string[]): Transform {
  const redactor = createSecretRedactor(secrets);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) { done(null, redactor.push(chunk)); },
    flush(done) { done(null, redactor.end()); }
  });
}
