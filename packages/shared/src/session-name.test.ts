import { describe, expect, it } from 'vitest';
import {
  SESSION_NAME_MAX_LENGTH,
  sessionNameConfigKey,
  normalizeSessionName,
  RuntimeError
} from './index.js';

describe('session-name helpers', () => {
  it('generates expected config key', () => {
    expect(sessionNameConfigKey('ses_123')).toBe('session_name:ses_123');
  });

  it('handles null as clear signal', () => {
    expect(normalizeSessionName(null)).toBeNull();
  });

  it('trims valid session names', () => {
    expect(normalizeSessionName('  Feature Auth Refactor  ')).toBe('Feature Auth Refactor');
    expect(normalizeSessionName('a'.repeat(80))).toBe('a'.repeat(80));
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['over 80 characters', 'a'.repeat(81)],
    ['LF newline', 'Line 1\nLine 2'],
    ['CR newline', 'Line 1\rLine 2'],
    ['CRLF newline', 'Line 1\r\nLine 2'],
    ['undefined', undefined],
    ['number', 123],
    ['object', {}],
  ])('rejects %s with INVALID_SESSION_NAME/400', (_label, value) => {
    expect(() => normalizeSessionName(value)).toThrowError(RuntimeError);
    try {
      normalizeSessionName(value);
    } catch (err) {
      expect(err).toBeInstanceOf(RuntimeError);
      expect((err as RuntimeError).code).toBe('INVALID_SESSION_NAME');
      expect((err as RuntimeError).statusCode).toBe(400);
    }
  });
});
