export const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}…` : text;

export const oneLine = (value: string | undefined, max: number) => {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
