// Keep partial index predicates shared with their readers so SQLite can match them.
export const usageFields = { context: 1, fiveHour: 2, sevenDay: 4 } as const;
export const commandCatalogCategory = 8;
export const backgroundWorkCategory = 9;

const usageMask = (path: string, bit: number) =>
  `CASE WHEN json_type(data,'${path}') IN ('integer','real') AND json_extract(data,'${path}')>=0 THEN ${bit} ELSE 0 END`;
// Index each usage event once. Its category identifies every field that can be
// used, even when an agent reports context and quota in separate events.
const category = `CASE WHEN json_valid(data) THEN CASE json_extract(data,'$.state')
  WHEN 'usage' THEN ${usageMask('$.used', usageFields.context)}
    + ${usageMask('$.rateLimits.fiveHour.usedPercent', usageFields.fiveHour)}
    + ${usageMask('$.rateLimits.sevenDay.usedPercent', usageFields.sevenDay)}
  WHEN 'commands' THEN CASE WHEN json_type(data,'$.availableCommands')='array' THEN ${commandCatalogCategory} ELSE 0 END
  WHEN 'background_work' THEN ${backgroundWorkCategory}
  ELSE 0 END ELSE 0 END`;
export const statusEvents = {
  name: 'events_visible_status',
  category,
  where: `type='status' AND ${category}>0`
};

export const statusOf = (value: number | 'm.column1') =>
  `${statusEvents.where} AND ${statusEvents.category}=${value}`;

export function latestUsageSequence(bit: typeof usageFields[keyof typeof usageFields], session: '@sessionId' | 's.id'): string {
  // One index seek for each of the four masks with this bit. ORDER BY across all
  // matching categories would read and sort every matching event.
  const values = [1, 2, 3, 4, 5, 6, 7].filter(mask => (mask & bit) !== 0).map(mask => `(${mask})`).join(',');
  return `SELECT MAX((SELECT sequence FROM events INDEXED BY ${statusEvents.name}
    WHERE session_id=${session} AND ${statusOf('m.column1')}
    ORDER BY sequence DESC LIMIT 1)) FROM (VALUES ${values}) m`;
}

/** 清空内容后的终端帧：保留行与序号，读方按空屏处理。 */
export const COMPACTED_TERMINAL_SCREEN = '{"text":"","screen":true,"compacted":true}';
export const retainedTerminalEvents = {
  name: 'events_retained_terminal',
  where: `type='raw_terminal' AND data<>'${COMPACTED_TERMINAL_SCREEN}'`
};
