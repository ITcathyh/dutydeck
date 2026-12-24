/** What Claude's transcript says about the UserPromptSubmit hooks of one submitted prompt. */
import type { PromptHookOutcome, SubmittedPromptContext } from '@dutydeck/cli-adapters';
import { promptContextDigest, promptContextKey } from '@dutydeck/cli-adapters/claude-terminal';
import { promptContextHeading } from '../prompt-context.js';
import { claudeInputText, normalizeInputText } from './input-receipt.js';

/** Claude records each hook's context as that hook returns, a few milliseconds apart; the rest follows within this. */
const CONTEXT_SETTLE_MS = 500;

interface Watch {
  matches(input: string): boolean;
  /** Digests of this prompt's context texts, and those not seen yet. */
  expected: ReadonlySet<string>;
  missing: Set<string>;
  /** Dutydeck material that belongs to another message was attached. */
  foreign: boolean;
  submitted: boolean;
  settling?: ReturnType<typeof setTimeout>;
  finish(outcome: PromptHookOutcome): void;
}

/**
 * Claude Code 2.1.x writes, for a prompt that goes ahead, the `user` record followed by one `attachment` record of type
 * `hook_additional_context` per hook that returned additionalContext, all before the request is sent. Text over its size cap is
 * replaced by a preview there, so only the exact text counts as delivered. A prompt a hook stopped has no `user` record at all,
 * only this `system/informational` record; its fixed first line and `preventContinuation` are what 2.1.295, 2.1.325 and 2.1.357
 * have in common, and all three put the text back into the composer.
 */
export class ClaudePromptHooks {
  private readonly watches = new Set<Watch>();

  wait(submission: { prompt: string; context: readonly string[] } | SubmittedPromptContext, signal: AbortSignal): Promise<PromptHookOutcome> {
    return new Promise((resolve, reject) => {
      const settle = (action: () => void) => { this.watches.delete(watch); clearTimeout(watch.settling); signal.removeEventListener('abort', abort); action(); };
      const abort = () => settle(() => reject(signal.reason instanceof Error ? signal.reason : new Error('Prompt hook watch cancelled')));
      const digests = 'key' in submission ? submission.parts : submission.context.map(promptContextDigest);
      const prompt = 'key' in submission ? undefined : normalizeInputText(submission.prompt).trim();
      const watch: Watch = {
        matches: input => 'key' in submission ? promptContextKey(input) === submission.key : normalizeInputText(input).trim() === prompt,
        expected: new Set(digests), missing: new Set(digests), foreign: false, submitted: false,
        finish: outcome => settle(() => resolve(outcome)),
      };
      this.watches.add(watch);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  observe(entry: any, baseline: boolean): void {
    if (baseline || !this.watches.size || entry?.isSidechain === true) return;
    if (entry.type === 'system' && entry.subtype === 'informational' && entry.preventContinuation === true && typeof entry.content === 'string'
      && entry.content.startsWith('UserPromptSubmit operation blocked by hook:') && entry.promptSubmitEnding?.promptKept !== true) {
      // The notice names the hook but not always the prompt, so it only speaks for the one prompt still waiting for its record.
      const waiting = [...this.watches].filter(watch => !watch.submitted);
      if (waiting.length === 1) waiting[0]!.finish({ state: 'blocked', reason: entry.content });
      return;
    }
    const input = claudeInputText(entry);
    const attached: unknown[] = entry.type === 'attachment' && entry.attachment?.type === 'hook_additional_context'
      && entry.attachment.hookEvent === 'UserPromptSubmit' && Array.isArray(entry.attachment.content) ? entry.attachment.content : [];
    // The first model output ends the window in which this prompt's context can still be recorded.
    const answered = entry.type === 'assistant' || entry.type === 'api-request' && entry.querySource === 'repl_main_thread';
    for (const watch of this.watches) {
      if (input !== undefined && watch.matches(input)) watch.submitted = true;
      for (const text of attached) {
        if (typeof text !== 'string') continue;
        const digest = promptContextDigest(text);
        watch.missing.delete(digest);
        if (!watch.expected.has(digest) && text.startsWith(promptContextHeading)) watch.foreign = true;
      }
      if (!watch.submitted) continue;
      if (watch.foreign) watch.finish({ state: 'mixed' });
      else if (answered) watch.finish({ state: watch.missing.size ? 'missing' : 'delivered' });
      else if (!watch.expected.size) watch.finish({ state: 'delivered' });
      else if (!watch.missing.size && !watch.settling) {
        // Material of another message can still follow this prompt's last part. Versions without `api-request` records would
        // otherwise leave the receipt open until the first answer.
        watch.settling = setTimeout(() => watch.finish({ state: 'delivered' }), CONTEXT_SETTLE_MS);
        watch.settling.unref();
      }
    }
  }
}
