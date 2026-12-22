import { expect, it } from 'vitest';
import { createSecretRedactor } from './stream-redactor.js';

const secret = 'tok/en+VALUE=0123456789';
const run = (chunks: Buffer[], secrets = [secret]) => {
  const redactor = createSecretRedactor(secrets);
  return Buffer.concat([...chunks.map(chunk => redactor.push(chunk)), redactor.end()]);
};
const split = (value: Buffer, size: number) => Array.from({ length: Math.ceil(value.length / size) }, (_, index) => value.subarray(index * size, (index + 1) * size));

it('removes the credential whatever the chunk boundaries are', () => {
  const text = Buffer.from(`前缀 ${secret} 中间 ${secret}${secret} 结尾 tok/en 正常`);
  for (let size = 1; size <= text.length; size++) {
    expect(run(split(text, size)).toString(), `chunk size ${size}`).toBe('前缀 [REDACTED] 中间 [REDACTED][REDACTED] 结尾 tok/en 正常');
  }
});

it.each([
  ['URL encoded', encodeURIComponent(secret)],
  ['JSON escaped', JSON.stringify(`a"${secret}`).slice(1, -1)],
  ...['', 'u:', 'us:', 'use:'].map(prefix => [`HTTP Basic after "${prefix}"`, Buffer.from(`${prefix}${secret}:tail`).toString('base64')]),
  ['base64url', Buffer.from(`x:${secret}`).toString('base64url')]
])('removes the %s form', (_name, encoded) => {
  const output = run(split(Buffer.from(`header ${encoded}\n`), 3)).toString();
  expect(output).toContain('[REDACTED]');
  // 残留的首尾字符还原不出凭据。
  for (const part of output.split('[REDACTED]')) expect(Buffer.from(part.replace('header ', ''), 'base64').toString()).not.toContain(secret.slice(0, 6));
});

it('removes a credential cut off at the end of the output but keeps ordinary endings', () => {
  expect(run([Buffer.from(`log ${secret.slice(0, 12)}`)]).toString()).toBe('log [REDACTED]');
  expect(run([Buffer.from('ends with tok')]).toString()).toBe('ends with tok');
});

it('removes every long line of a multi-line credential', () => {
  const pem = '-----BEGIN KEY-----\nAAAABBBBCCCCDDDDEEEE\nFFFFGGGGHHHHIIIIJJJJ\n-----END KEY-----';
  expect(run([Buffer.from('x AAAABBBBCCCCDDDDEEEE y\r\nFFFFGGGGHHHHIIIIJJJJ')], [pem]).toString()).toBe('x [REDACTED] y\r\n[REDACTED]');
});

it('passes other bytes through unchanged and without delay', () => {
  const bytes = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256));
  expect(run(split(bytes, 7)).equals(bytes)).toBe(true);
  expect(createSecretRedactor([secret]).push(Buffer.from('progress 50%')).toString()).toBe('progress 50%');
});
