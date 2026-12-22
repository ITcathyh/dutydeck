import { sep } from 'node:path';

export function isSameOrIntersectingPath(a: string, b: string): boolean {
  if (a === b) return true;
  const sepWithA = a.endsWith(sep) ? a : a + sep;
  const sepWithB = b.endsWith(sep) ? b : b + sep;
  return a.startsWith(sepWithB) || b.startsWith(sepWithA);
}
