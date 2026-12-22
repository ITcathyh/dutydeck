import { expect, it } from 'vitest';
import { checkLarkVoice } from './checks.js';

const raw = (patch: object = {}) => JSON.stringify([{ appId: 'cli_a', name: '示例机器人', listening: true, voiceTranscription: true, ...patch }]);

it('开了语音转文字但没有 ffmpeg 时提示', () => {
  const check = checkLarkVoice(raw(), () => false);
  expect(check).toMatchObject({ id: 'lark.voice', level: 'warn' });
  expect(check!.detail).toContain('示例机器人（cli_a）');
  expect(check!.remedy).toContain('speech_to_text:speech');
});

it.each([
  ['没开启', raw({ voiceTranscription: false }), false], ['没在监听', raw({ listening: false }), false],
  ['装了 ffmpeg', raw(), true], ['没有机器人', undefined, false], ['配置损坏', '{', false]
])('%s时不出这一项', (_name, bots, installed) => { expect(checkLarkVoice(bots, () => installed)).toBeUndefined(); });
