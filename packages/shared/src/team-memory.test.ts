import { expect, it } from 'vitest';
import { teamMemorySpeaker } from './team-memory.js';

it('写谁说的：按存下来的标记跳过提问，不看原话；取最后一条不是提问的，全是提问时取最后一条', () => {
  const asked = { quote: '很长的提问被截断了…', question: true as const }, again = { ...asked }, lead = { quote: '辛苦看下导出，一直报错' }, answered = { quote: '什么格式都能导出？对' }, later = { quote: '还是五万行' };
  expect(teamMemorySpeaker([lead, asked, answered])).toBe(answered); expect(teamMemorySpeaker([asked, answered, again])).toBe(answered);
  expect(teamMemorySpeaker([asked, answered, later])).toBe(later);
  expect(teamMemorySpeaker([asked, again])).toBe(again); expect(teamMemorySpeaker([asked])).toBe(asked); expect(teamMemorySpeaker([])).toBeUndefined();
});
