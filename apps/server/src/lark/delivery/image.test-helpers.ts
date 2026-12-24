/** 测试用的最小图片：结构完整，label 写在注释块里，用来区分内容。 */
const ascii = (value: string) => Buffer.from(value, 'latin1');
const chunk = (type: string, data: Buffer) => { const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, ascii(type), data, Buffer.alloc(4)]); };
export const pngImage = (label = '') => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])), chunk('tEXt', ascii(`label\0${label}`)), chunk('IDAT', Buffer.from([1, 2, 3])), chunk('IEND', Buffer.alloc(0))]);
export const jpegImage = () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xda, 0, 4, 0, 0, 0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xda, 0, 3, 0, 0x44, 0xff, 0xd9]);
export const gifImage = () => Buffer.concat([ascii('GIF89a'), Buffer.from([1, 0, 1, 0, 0x80, 0, 0, 1, 1, 1, 2, 2, 2, 0x21, 0xf9, 4, 0, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b])]);
export const webpImage = () => { const body = Buffer.concat([ascii('WEBPVP8L'), Buffer.from([4, 0, 0, 0, 0x2f, 0, 0, 0])]); const size = Buffer.alloc(4); size.writeUInt32LE(body.length); return Buffer.concat([ascii('RIFF'), size, body]); };
