import { describe, expect, it } from 'vitest';
import { queryKeys } from './query-keys';

describe('skills query keys', () => {
  it('separates sessions with the same execution cwd and source but different workspace roots', () => {
    expect(queryKeys.skills('/worktree/task', 'lark:chat', '/repo/alpha'))
      .not.toEqual(queryKeys.skills('/worktree/task', 'lark:chat', '/repo/beta'));
  });
});
