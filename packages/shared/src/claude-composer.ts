import stringWidth from 'string-width';

/** Claude can put the session title at the right end of the top rule. Both rules span the same terminal cells. */
export function matchingClaudeComposerBorders(top: string | undefined, bottom: string | undefined): boolean {
  if (!top || !bottom || !/^─{8,}$/.test(bottom)) return false;
  return top === bottom || /^─{8,} \S[^\x00-\x1f\x7f]* ─$/u.test(top) && stringWidth(top) === bottom.length;
}
