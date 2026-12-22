import { collapsiblePanel } from '../../bots/card/card-elements.js';
import { larkCardDateTime } from './status.js';
import type { LarkCardElement } from './renderer-errors.js';

export function withAgentHandoffs(elements: LarkCardElement[], input: { agentHandoffs?: string[] }, terminal: boolean) {
  const rows = input.agentHandoffs;
  if (!rows?.length) return elements;
  const content = [...rows.slice(0, 30), ...(rows.length > 30 ? [`另有 ${rows.length - 30} 项，请在原话题核对。`] : [])].join('\n');
  const previous = elements.find(item => item.element_id === 'agent_handoffs');
  if (previous?.elements?.[0]?.text?.content === content && (!terminal || previous.header?.title?.content?.includes('截至'))) return elements;
  const title = `机器人交接（${rows.length}）${terminal ? ' · 截至 ' + larkCardDateTime(Date.now()) : ''}`;
  const panel = collapsiblePanel('agent_handoffs', { tag: 'markdown', content: title, text_size: 'notation' },
    [{ tag: 'div', text: { tag: 'plain_text', content } }]);
  return [...elements.filter(item => item !== previous), panel];
}
