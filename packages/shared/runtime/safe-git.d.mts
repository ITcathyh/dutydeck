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
export function runSafeGit(
  location: readonly string[],
  args: readonly string[],
  options: { env: Record<string, string | undefined>; timeout?: number; maxBuffer?: number; configFor?: readonly string[] }
): Promise<{ stdout: string; stderr: string }>;
