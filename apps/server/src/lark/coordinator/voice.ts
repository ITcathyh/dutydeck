import { larkMessageAnchor } from '../inbox/message-anchor.js';
import type { LarkMessageResource } from '../inbox/message-content.js';
import { LarkServiceError } from '../../bots/errors.js';
import { AudioTranscodeError, pcmBytesPerSecond, transcodeToPcm16k, type AudioTranscodeFailure } from '../../platform/audio-transcode.js';
import { clipCodePoints, escapeLarkPromptEcho } from './queue-summary.js';
import { larkTurnRequestKey } from './turn-request.js';
import type { CoordinatorState } from './state.js';
import type { LarkTask } from './coordinator.js';

// 语音消息转文字。识别结果只作为普通请求的正文：前缀让它不可能被当成斜杠命令、控制语或确认词。

export const larkVoicePrefix = '（语音转写）';
export const larkVoiceCannotAnswer = '语音不能用来回答提问或确认，请打字回复，或在卡片上操作。';
/** 飞书识别接口建议的单次上限；半秒余量给编码补齐。 */
const voiceMaxSeconds = 60.5;
/** 一分钟语音远小于这个值；超过说明不是正常的语音消息。 */
const voiceMaxBytes = 5 * 1024 * 1024;

const tooLong = '语音超过 60 秒，无法转成文字，请分成几段重新发送，或直接发文字。';
const transcodeFailures: Record<AudioTranscodeFailure, string> = {
  ffmpeg_missing: '运行机器人的电脑上没有安装 ffmpeg，无法转写语音；请联系管理员安装后重新发送，或直接发文字。',
  timeout: '语音转换超时，请稍后重新发送，或直接发文字。',
  too_long: tooLong,
  invalid: '这段语音的格式无法读取，请重新录一条，或直接发文字。'
};

/** 这条消息自带的语音附件。转写完成后附件从任务里去掉，所以重放、重试和审批续跑不会再识别一次。 */
export function larkVoiceResource(task: Pick<LarkTask, 'event' | 'resources'>): (LarkMessageResource & { durationMs: number }) | undefined {
  if (task.event.messageType !== 'audio') return undefined;
  let content: { file_key?: unknown; duration?: unknown };
  try { content = JSON.parse(task.event.content); } catch { return undefined; }
  const resource = task.resources.find(item => item.key === content?.file_key);
  return resource ? { ...resource, durationMs: Number(content.duration) || 0 } : undefined;
}

/** 过程卡上的「语音内容：…」。 */
export function larkVoiceNote(task: LarkTask): string | undefined {
  return task.event.messageType === 'audio' && task.prompt.startsWith(larkVoicePrefix)
    ? `语音内容：${escapeLarkPromptEcho(clipCodePoints(task.prompt.slice(larkVoicePrefix.length), 500))}` : undefined;
}

function recognitionFailure(error: unknown): string {
  if (!(error instanceof LarkServiceError)) return '语音识别请求失败，请稍后重新发送，或直接发文字。';
  if (error.upstreamCode === 99991672 || error.details?.permissionViolations) return '机器人缺少语音识别权限，请管理员在飞书开放平台开通 speech_to_text:speech 并发布新版本后重新发送。';
  if (error.upstreamCode === 99991400 || Number(error.details?.upstreamHttpStatus) === 429) return '语音识别请求太频繁，请稍后重新发送，或直接发文字。';
  const code = Number.isFinite(error.upstreamCode) ? `（飞书错误码 ${error.upstreamCode}）` : '';
  return `飞书语音识别失败${code}，请稍后重新发送或直接发文字；反复失败请管理员检查语音识别权限和租户版本（免费版不支持）。`;
}

/** 调用方须先完成准入、唤醒和授权判断。失败时返回一句给发送人看的原因，不抛错。 */
export async function transcribeLarkVoice(state: CoordinatorState, task: Pick<LarkTask, 'event' | 'config' | 'prompt' | 'turn' | 'contextReadAbort' | 'voiceAnswers'>, resource: LarkMessageResource & { durationMs: number }):
  Promise<{ prompt: string } | { failure: string; reason: 'participation_usage_cap' | 'processing_failed' }> {
  const { event, config } = task;
  const signal = task.contextReadAbort!.signal;
  const failed = (failure: string) => ({ failure, reason: 'processing_failed' as const });
  // 这里只读地核对用量上限，次数仍由派发时占用。
  const refusal = await state.workflowOptions.usage?.refusal(config.appId, event.chatId, { namespace: 'runtime', key: larkTurnRequestKey(config.appId, event.messageId, task.turn),
    actor: event.senderOpenId ? { kind: 'channel', appId: config.appId, id: event.senderOpenId } : { kind: 'unspecified' } }, true, event.chatType === 'p2p' ? 'private' : 'shared');
  if (refusal) return { failure: refusal, reason: 'participation_usage_cap' };
  if (resource.durationMs > voiceMaxSeconds * 1000) return failed(tooLong);
  let audio: Uint8Array;
  try { audio = (await state.service.downloadMessageResource(larkMessageAnchor(event), resource.key, 'file', signal)).data; }
  catch (error) {
    state.log.warn({ error, messageId: event.messageId }, '下载语音消息失败');
    return failed('语音下载失败，请重新发送，或直接发文字。');
  }
  if (audio.byteLength > voiceMaxBytes) return failed(tooLong);
  let pcm: Buffer;
  try { pcm = await transcodeToPcm16k(audio, { maxSeconds: voiceMaxSeconds, signal }); }
  catch (error) {
    state.log.warn({ error, messageId: event.messageId }, '语音转码失败');
    return failed(transcodeFailures[error instanceof AudioTranscodeError ? error.reason : 'invalid']);
  }
  let text: string;
  try { text = await state.service.recognizeSpeech(pcm, signal); }
  catch (error) {
    state.log.warn({ error, messageId: event.messageId, seconds: pcm.length / pcmBytesPerSecond }, '语音识别失败');
    return failed(recognitionFailure(error));
  }
  if (!text) return failed('没有听出语音内容，请靠近麦克风重新录一条，或直接发文字。');
  // 说的正好是待回答提问的选项：打字会算作答案，语音不算，也不能另起一条排在提问后面。识别结果常带句末标点，先去掉。
  if (task.voiceAnswers?.(text.replace(/[\s。！？，.!?,]+$/u, ''))) return failed(larkVoiceCannotAnswer);
  return { prompt: task.prompt.replace(`[${resource.label}]`, () => `${larkVoicePrefix}${text}`) };
}
