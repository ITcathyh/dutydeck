// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectiveSendMode, readBusySendDefault, SEND_DEFAULT_STORAGE_KEY, writeBusySendDefault } from './send-default';
import { composerDraftKey, readComposerDraft, resetComposerDrafts, updateComposerDraft } from './composer-draft';

beforeEach(() => { localStorage.clear(); resetComposerDrafts(); });
afterEach(() => vi.restoreAllMocks());

describe('default send mode while a turn is running', () => {
  it('stays queue until the user picks steer, and never remembers interrupt', () => {
    expect(readBusySendDefault()).toBe('queue');
    writeBusySendDefault('steer');
    expect(readBusySendDefault()).toBe('steer');
    localStorage.setItem(SEND_DEFAULT_STORAGE_KEY, 'interrupt');
    expect(readBusySendDefault()).toBe('queue');
  });

  it('works for this tab when local storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    writeBusySendDefault('steer');
    expect(readBusySendDefault()).toBe('steer');
  });

  it('applies to drafts without an explicit choice and falls back to queue when the agent cannot steer', () => {
    const key = composerDraftKey('s');
    updateComposerDraft(key, { text: '补充' });
    expect(effectiveSendMode(readComposerDraft(key), 'steer', true)).toEqual({ mode: 'steer', steerUnavailable: false });
    expect(effectiveSendMode(readComposerDraft(key), 'steer', false)).toEqual({ mode: 'queue', steerUnavailable: true });
    updateComposerDraft(key, { mode: 'interrupt' });
    expect(effectiveSendMode(readComposerDraft(key), 'steer', true)).toEqual({ mode: 'interrupt', steerUnavailable: false });
  });

  it('shows 排队 for a plan-first message, which never joins the running turn', () => {
    const key = composerDraftKey('p');
    updateComposerDraft(key, { text: '先出计划', planFirst: true });
    expect(effectiveSendMode(readComposerDraft(key), 'steer', true)).toEqual({ mode: 'queue', steerUnavailable: false });
    expect(effectiveSendMode(readComposerDraft(key), 'steer', false)).toEqual({ mode: 'queue', steerUnavailable: false });
  });

  it('keeps the mode already saved in an existing draft', () => {
    const key = composerDraftKey('old');
    localStorage.setItem(key, JSON.stringify({ text: 'old saved draft', references: [], mode: 'queue', planFirst: false, revision: 4 }));
    expect(effectiveSendMode(readComposerDraft(key), 'steer', true).mode).toBe('queue');
  });
});
