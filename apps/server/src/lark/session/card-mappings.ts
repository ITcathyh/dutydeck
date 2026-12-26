import type { ChannelMapping, ChannelMappingRepository } from '@dutydeck/shared';

export async function listSessionCards(repo: ChannelMappingRepository, channel: string, sessionId: string, order: 'oldest' | 'newest') {
  const compare = (a: ChannelMapping, b: ChannelMapping) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  const sorted = (rows: ChannelMapping[]) => rows.filter(row => row.sessionId === sessionId)
    .sort(order === 'oldest' ? compare : (a, b) => compare(b, a));
  const cards = sorted(await repo.list(channel, sessionId));
  // Stable sort inherits the query order on ties. Even distinct Unicode IDs can compare equal.
  if (cards.some((card, i) => i > 0 && compare(cards[i - 1]!, card) === 0)) return sorted(await repo.list(channel));
  return cards;
}
