/**
 * 总览的运行摘要：任务概况，加上每个会话最近一次最终答复和仍在等回答的飞书确认。
 * 事件只走索引按会话定位（events_session_terminal / events_session_seq_type / events_user_text），不扫事件表；
 * 已结算的答复不会再变，按结算事件缓存，重复拉取只剩一条查询。
 */
import type Database from 'better-sqlite3';
import { BACKGROUND_FOLLOWUP, larkConfirmationTimeoutMs, redactedExcerptLine, type RunSummary, type RunSummaryRecord } from '@dutydeck/shared';
import { larkPendingAskIndex } from './config-query.js';
import { cachedStatement } from './statement-cache.js';

/** 读到这么长还没有正文就放弃，避免超长代码输出拖慢总览。 */
const ANSWER_HEAD_LIMIT = 32_000;
const LINE_LIMIT = 2_000;
type Answer = { present: boolean; line?: string };
type Row = RunSummary & { resultId: string | null; resultSequence: number; resultAt: string; resultTaskId: string; resultAttemptId: string | null; current: number | null; question: string | null };

const lineOf = (text: string) => redactedExcerptLine(text)?.slice(0, LINE_LIMIT);
const ask = (field: string) => `json_extract(value,'$.${field}')`;

// SQLite's default TRIM only removes ASCII spaces; match JS trim so a
// whitespace-only first task never hides the first meaningful prompt.
const whitespace = '\u0009\u000a\u000b\u000c\u000d \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

// asks：已落库、仍可回答的飞书确认，同一会话取最早问的那个（进程内等待中的提问由服务端从内存补）。
// 没有截止时间的旧记录按发卡时间推算（与飞书侧 confirmationDeadline 同一规则）。
// counted：有内容且未取消的任务。第一轮就停在飞书确认上的会话只有一条已取消的任务，有待答问题时照样出一行。
// d：最近一次已完成轮次的结算事件。current：它之后没有别的轮次结束、失败或正在执行。
const summaryQuery = `WITH asks AS (
  SELECT ${ask('sessionId')} AS session_id, ${ask('question')} AS question,
    MIN(COALESCE(${ask('cardCreatedAt')},${ask('updatedAt')},'')) AS asked_at
  FROM configs WHERE ${larkPendingAskIndex.where} AND json_type(value,'$.durable')='object'
    AND CASE WHEN ${ask('expiresAt')} IS NULL THEN COALESCE(${ask('cardCreatedAt')},${ask('updatedAt')})>@sentAfter
      ELSE ${ask('expiresAt')}>@now END
  GROUP BY 1
), counted AS (
  SELECT session_id,created_at,updated_at,status FROM tasks t
  WHERE length(trim(prompt, @whitespace)) > 0 AND (status != 'cancelled'
    OR session_id IN (SELECT session_id FROM asks) AND NOT EXISTS (SELECT 1 FROM tasks o
      WHERE o.session_id=t.session_id AND o.status != 'cancelled' AND length(trim(o.prompt, @whitespace)) > 0))
), grouped AS (
  SELECT session_id, MIN(created_at) AS first_created_at,
    MAX(COALESCE(NULLIF(updated_at,''),created_at)) AS latest,
    SUM(status='queued') AS queued
  FROM counted GROUP BY session_id
)
SELECT g.session_id AS sessionId,t.id AS taskId,trim(t.prompt, @whitespace) AS prompt,t.status,
  g.latest AS updatedAt,g.queued AS queuedCount,
  d.id AS resultId,d.sequence AS resultSequence,d.timestamp AS resultAt,d.task_id AS resultTaskId,d.attempt_id AS resultAttemptId,
  d.id IS NOT NULL
    AND d.task_id IS (SELECT task_id FROM events INDEXED BY events_session_terminal
      WHERE session_id=g.session_id AND type IN ('error','completed') AND task_id IS NOT NULL ORDER BY sequence DESC LIMIT 1)
    AND NOT EXISTS (SELECT 1 FROM tasks n WHERE n.session_id=g.session_id
      AND (n.status IN ('running','reconcile_required','legacy_unresolved') OR n.status IN ('failed','interrupted') AND n.updated_at>d.timestamp)) AS current,
  asks.question
FROM grouped g JOIN tasks t ON t.rowid = (
  SELECT rowid FROM tasks
  WHERE session_id=g.session_id AND created_at=g.first_created_at AND length(trim(prompt, @whitespace)) > 0
  ORDER BY status='cancelled', rowid LIMIT 1
)
LEFT JOIN events d ON d.rowid = (
  SELECT e.rowid FROM events e INDEXED BY events_session_terminal
  JOIN tasks c ON c.id=e.task_id AND c.session_id=e.session_id AND c.status='completed'
  WHERE e.session_id=g.session_id AND e.type IN ('error','completed') AND e.type='completed'
  ORDER BY e.sequence DESC LIMIT 1
)
LEFT JOIN asks ON asks.session_id=g.session_id
ORDER BY g.session_id`;

export function createRunSummaryReader(db: Database.Database) {
  // 按结算事件缓存；每次只留下本次结果里出现的条目。
  let answers = new Map<string, Answer>();

  function readAnswer(sessionId: string, sequence: number): Answer {
    const prompt = cachedStatement(db, `SELECT sequence FROM events INDEXED BY events_user_text
      WHERE type='text' AND json_valid(data) AND json_extract(data,'$.role')='user' AND session_id=? AND sequence<?
      ORDER BY sequence DESC LIMIT 1`).pluck().get(sessionId, sequence) as number | undefined;
    // 最终答复是最后一次工具调用、思考、用户消息、上一轮结束或可重试报错之后的助手文本。
    const activity = cachedStatement(db, `SELECT sequence FROM events INDEXED BY events_session_seq_type
      WHERE session_id=? AND sequence>? AND sequence<? AND (type IN ('tool_call','tool_result','thinking','completed')
        OR type='error' AND json_valid(data) AND json_extract(data,'$.retryable')=1)
      ORDER BY sequence DESC LIMIT 1`).pluck().get(sessionId, prompt ?? 0, sequence) as number | undefined;
    const boundary = activity ?? prompt ?? 0;
    // 人工确认完成时，结算时追加的确认说明排在最后，答复只有它；断线前的文字没有经过确认。
    const verified = cachedStatement(db, `SELECT json_extract(data,'$.text') AS text,json_extract(data,'$.recovery') IS NOT NULL AS manual
      FROM events INDEXED BY events_session_seq_type
      WHERE session_id=? AND sequence>? AND sequence<? AND type='text' AND json_valid(data) ORDER BY sequence DESC LIMIT 1`)
      .get(sessionId, boundary, sequence) as { text: unknown; manual: number } | undefined;
    const chunks = cachedStatement(db, `SELECT json_extract(data,'$.text') AS text,json_extract(data,'$.role') AS role,
        json_extract(data,'$.origin') AS origin,json_extract(data,'$.audit') AS audit,
        EXISTS(SELECT 1 FROM json_each(events.data,'$.parts') WHERE json_extract(value,'$.type') NOT IN ('text','unsupported')) AS media
      FROM events INDEXED BY events_session_seq_type
      WHERE session_id=? AND sequence>? AND sequence<? AND type='text' AND json_valid(data) ORDER BY sequence`)
      .iterate(sessionId, verified?.manual ? sequence : boundary, sequence) as IterableIterator<{ text: unknown; role: unknown; origin: unknown; audit: unknown; media: number }>;
    let head = verified?.manual && typeof verified.text === 'string' ? verified.text : '', media = false;
    for (const chunk of chunks) {
      if (chunk.role === 'user' || chunk.origin === BACKGROUND_FOLLOWUP || chunk.audit) continue;
      // 只有图片等非文字内容的答复也是结果，只是没有摘录。
      media ||= Boolean(chunk.media);
      if (typeof chunk.text !== 'string') continue;
      head += chunk.text;
      if (head.length >= ANSWER_HEAD_LIMIT) { head = head.slice(0, ANSWER_HEAD_LIMIT); break; }
    }
    return { present: media || Boolean(head.trim()), line: lineOf(head) };
  }

  return (): RunSummaryRecord[] => {
    const now = Date.now();
    const rows = cachedStatement(db, summaryQuery).all({ whitespace, now: new Date(now).toISOString(), sentAfter: new Date(now - larkConfirmationTimeoutMs).toISOString() }) as Row[];
    const kept = new Map<string, Answer>();
    const records = rows.map(({ resultId, resultSequence, resultAt, resultTaskId, resultAttemptId, current, question, ...summary }) => {
      const record: RunSummaryRecord = summary;
      const questionLine = question ? lineOf(question) : undefined;
      if (questionLine) record.questionLine = questionLine;
      if (!resultId) return record;
      const final = answers.get(resultId) ?? readAnswer(record.sessionId, resultSequence);
      kept.set(resultId, final);
      if (!final.present) return record;
      record.result = { taskId: resultTaskId, ...(resultAttemptId ? { attemptId: resultAttemptId } : {}), sequence: resultSequence, at: resultAt };
      if (current && final.line) record.answerLine = final.line;
      return record;
    });
    answers = kept;
    return records;
  };
}
