export const formatLocalDateTime = (value: string | number): string => new Date(value).toLocaleString();

export const formatZhDateTime24h = (value: string | number | Date, timeZone?: string): string =>
  new Date(value).toLocaleString('zh-CN', { timeZone, hour12: false });

export const formatZhDateTime = (value: string | number): string => new Date(value).toLocaleString('zh-CN');

export function formatRecordedTime(iso: string | null | undefined): string {
  if (!iso) return '未知时间';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : formatZhDateTime24h(date);
}
