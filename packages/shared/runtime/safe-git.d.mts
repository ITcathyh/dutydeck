export const SAFE_GIT_CONFIG: readonly string[];
export function safeGitEnvironment(
  inherited: Record<string, string | undefined>,
  configured?: Record<string, string | undefined>
): Record<string, string>;
export function safeGitConfigFromListing(listing: string): string[];
export function safeGitConfigFor(
  location: readonly string[],
  options: { env: Record<string, string | undefined>; timeout?: number }
): Promise<string[]>;
interface RunSafeGitOptions { env: Record<string, string | undefined>; timeout?: number; maxBuffer?: number; configFor?: readonly string[] }
export function runSafeGit(location: readonly string[], args: readonly string[], options: RunSafeGitOptions & { encoding: 'buffer' }): Promise<{ stdout: Buffer; stderr: Buffer }>;
export function runSafeGit(location: readonly string[], args: readonly string[], options: RunSafeGitOptions): Promise<{ stdout: string; stderr: string }>;
