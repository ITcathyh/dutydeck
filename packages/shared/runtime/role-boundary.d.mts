import type { ApprovalRule, OperationContent, RoleBoundary, RoleProfile, ToolCategory } from '@dutydeck/shared';

export function toolCategory(event: unknown): ToolCategory | 'internal';
export function matchesToolName(pattern: string, name: string): boolean;
export function parseShellCommand(command: unknown): { error: string; segments?: undefined } | { error?: undefined; segments: Array<{ words: Array<{ text: string; bare: boolean; glob: boolean }>; redirects: Array<{ mode: 'read' | 'write'; duplicate?: boolean; target: { text: string } }>; operator: string }> };
export function operationPatternError(pattern: string): string | undefined;
export function commandPatternError(pattern: string): string | undefined;
export function commandReason(profile: RoleProfile, command: unknown, context: { cwd?: string; root: string; host?: RoleBoundary['host'] }): string;
export function roleBoundaryReason(boundary: Pick<RoleBoundary, 'profiles' | 'host'> | undefined, event: unknown, context: { root: string }): string;
export function matchOperationRules<T extends Pick<ApprovalRule, 'category' | 'commands' | 'tools'>>(rules: readonly T[] | undefined, operation: Pick<OperationContent, 'kind' | 'name' | 'text' | 'category' | 'external'>, host?: RoleBoundary['host']): T[];
export function possibleOperationRules<T extends Pick<ApprovalRule, 'category' | 'tools'>>(rules: readonly T[] | undefined, operation: Pick<OperationContent, 'external'>): T[];
export function externalOperationName(systemId: string, operation?: string): string;
export function operationOf(event: unknown): (OperationContent & { description?: string }) | undefined;
export function editTargets(event: unknown): unknown[];
