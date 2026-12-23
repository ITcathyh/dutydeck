import type { NodeDispatchInput } from '@dutydeck/shared';
import type { PermissionMode, Session } from '../api';

export type NewSessionDraft = {
  agentId: string;
  cwd: string;
  workspaceMode: 'shared' | 'worktree';
  model: string;
  codexProfile: string;
  reasoningEffort: string;
  permissionMode: PermissionMode;
  goal: string;
  createdSession?: Session;
  sendOperation?: { goal: string; key: string };
};

// Like management drafts, survives view unmounts for this page lifetime only.
// Keep task and schedule setup separate, and never reuse a draft across instances.
export const newSessionDrafts = new Map<string, NewSessionDraft>();

/** 派给其他机器、还没收到确认的那次提交，按机器保存。关掉弹窗再打开，同样的内容仍用原来的编号，不会执行两次。 */
export const nodeDispatchDrafts = new Map<string, NodeDispatchInput>();
