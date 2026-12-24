/**
 * 飞书图片附件按文件头识别真实格式。
 *
 * 下载接口回传的 contentType 与资源自带的文件名都可能与实际字节不符
 * （扩展名是 .jpg 的 GIF、服务端误标 image/jpeg 的 PNG），扩展名信任会让
 * 本地读取工具按错误格式解析。这里只读取有限长度的文件头做匹配，不做解码/转码。
 */

export interface DetectedImageFormat {
  extension: string;
  mimeType: string;
}

export function detectImageFormat(bytes: Uint8Array): DetectedImageFormat | undefined {
  // 仅匹配签名（6 字节）会把截断/伪造的短头误判成 GIF；完整文件头至少还要
  // 逻辑屏幕描述符（7 字节），与 botmux 同口径取 13。
  if (bytes.length >= 13 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) {
    return { extension: '.gif', mimeType: 'image/gif' };
  }
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { extension: '.png', mimeType: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: '.jpg', mimeType: 'image/jpeg' };
  }
  if (bytes.length >= 16
    && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP'
    && ['VP8 ', 'VP8L', 'VP8X'].includes(ascii(bytes, 12, 16))) {
    return { extension: '.webp', mimeType: 'image/webp' };
  }
  return undefined;
}

/**
 * 要发出去的图片：按格式的结构从头走到结尾，只留图片本身。结尾之后附带的内容去掉；
 * 只有文件头像图片、或没写完整的返回 undefined。不解码像素，也不改图片自带的说明信息（EXIF、注释块）。
 */
export function imageContent(bytes: Uint8Array): Uint8Array | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ends = { '.png': pngEnd, '.jpg': jpegEnd, '.gif': gifEnd, '.webp': webpEnd } as Record<string, (view: DataView) => number>;
  try {
    const end = ends[detectImageFormat(bytes)?.extension ?? '']?.(view);
    return end !== undefined && end <= bytes.length ? bytes.subarray(0, end) : undefined;
  } catch (error) {
    // 结构指向了文件之外：图片不完整。
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** 每块是 4 字节长度、4 字节类型、内容、4 字节校验；以 IHDR 开头、IEND 结束。 */
function pngEnd(view: DataView): number {
  const type = (at: number) => view.getUint32(at + 4);
  if (type(8) !== 0x49484452) return Infinity;
  for (let at = 8; ; at += 12 + view.getUint32(at)) if (type(at) === 0x49454e44) return at + 12 + view.getUint32(at);
}

/** 标记段逐段跳过；SOS 之后是压缩数据，其中 FF00 和 RST 不是标记。 */
function jpegEnd(view: DataView): number {
  for (let at = 2; ;) {
    if (view.getUint8(at) !== 0xff) return Infinity;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd9) return at + 2;
    at += 2 + (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7 ? 0 : view.getUint16(at + 2));
    if (marker !== 0xda) continue;
    for (; ; at++) {
      if (view.getUint8(at) !== 0xff) continue;
      const next = view.getUint8(at + 1);
      if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
    }
  }
}

function gifEnd(view: DataView): number {
  const colors = (flags: number) => flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0;
  const blocks = (at: number) => { while (view.getUint8(at)) at += 1 + view.getUint8(at); return at + 1; };
  for (let at = 13 + colors(view.getUint8(10)); ;) {
    const kind = view.getUint8(at);
    if (kind === 0x3b) return at + 1;
    if (kind === 0x21) at = blocks(at + 2);
    else if (kind === 0x2c) at = blocks(at + 11 + colors(view.getUint8(at + 9)));
    else return Infinity;
  }
}

/** RIFF 头里写着总长度；其中的块要正好排满。 */
function webpEnd(view: DataView): number {
  const end = 8 + view.getUint32(4, true);
  let at = 12;
  while (at < end) { const size = view.getUint32(at + 4, true); at += 8 + size + size % 2; }
  return at === end ? end : Infinity;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return Buffer.from(bytes.subarray(start, end)).toString('ascii');
}

/**
 * GIF 可能包含多帧，单帧预览只能看到其中一帧。提示 Agent 按时间顺序查看/抽帧后
 * 再描述动作，不要把单帧当成完整内容。
 */
export function gifSequenceHint(mimeType: string | undefined): string | undefined {
  return mimeType === 'image/gif'
    ? '该 GIF 可能包含多帧，单张预览只能看到其中一帧；描述动作或用户操作前请按时间顺序查看或抽取各帧。'
    : undefined;
}
