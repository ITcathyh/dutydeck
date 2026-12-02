import type Database from 'better-sqlite3';
import type { ExecutionTask, Session, TaskAttempt } from '@dutydeck/shared';
import type { OpenControl } from '../database-control.js';

/** Connection, statement cache and row readers that createTaskExecutionRepository shares with its sub-factories. */
export interface ExecutionRepositoryContext {
  db: Database.Database;
  control: OpenControl;
  cached(sql: string): Database.Statement;
  authority(): 'legacy' | 'ledger_v1';
  requireLedger(): void;
  session(sessionId: string): Session;
  task(taskId: string): ExecutionTask | undefined;
  attempt(attemptId: string): TaskAttempt | undefined;
  attempts(sessionId: string): TaskAttempt[];
}
