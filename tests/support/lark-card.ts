import type { LarkCardInput } from '../../apps/server/src/lark/api/types.js';
import { buildLarkCard } from '../../apps/server/src/lark/cards/layout.js';

export function components(value: unknown): Record<string, any>[] {
  if (Array.isArray(value)) return value.flatMap(components);
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, any>;
  return [...(typeof record.tag === 'string' ? [record] : []), ...Object.values(record).flatMap(components)];
}

export function findElement(node: unknown, id: string): Record<string, any> | undefined {
  if (!node || typeof node !== 'object') return;
  const record = node as Record<string, any>;
  if (!Array.isArray(node) && record.element_id === id) return record;
  for (const value of Array.isArray(node) ? node : Object.values(record)) {
    const found = findElement(value, id);
    if (found) return found;
  }
}

export function callbackValues(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    for (const item of node) callbackValues(item, out);
  } else if (node && typeof node === 'object') {
    const record = node as Record<string, any>;
    for (const behavior of record.behaviors ?? []) {
      if (behavior?.type === 'callback' && behavior.value) out.push(behavior.value);
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') callbackValues(value, out);
    }
  }
  return out;
}

export function callbackValueOf(card: LarkCardInput, elementId: string) {
  const button = components(buildLarkCard(card)).find(element => element.element_id === elementId && element.tag === 'button');
  return button?.behaviors?.find((behavior: any) => behavior.type === 'callback')?.value;
}
