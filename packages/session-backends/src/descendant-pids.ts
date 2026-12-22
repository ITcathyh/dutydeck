import { processTreePids, scanProcesses } from '@dutydeck/shared/execution';

/** Includes roots; callers validate ownership and resolve physical identities. A process exiting mid-scan is skipped; any other /proc failure throws. */
export function descendantPids(roots: number[], stats?: Map<string, string>): number[] {
  return processTreePids(scanProcesses({ raw: stats, strict: true }), roots, { allRoots: true });
}
