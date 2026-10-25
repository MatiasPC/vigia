import {
  COUNTER_RETENTION_DAYS,
  EVENT_RETENTION_DAYS,
  PURGE_CHUNK_ROWS,
  PURGE_MAX_CHUNKS_PER_RUN,
  RATE_LIMIT_RETENTION_DAYS,
} from "../config";

/**
 * One table the daily purge trims: rows whose `time` sorts before the instant `days` days ago (ISO-8601 text, so
 * the comparison is lexicographic). `time` is a column, or an expression, over the table aliased `t`. The table must
 * have a project_id column and an index on (project_id, <time column>), so a chunk finds expired rows through it.
 */
export interface PurgeStep {
  table: string;
  time: string;
  days: number;
}

export const PURGE_STEPS: readonly PurgeStep[] = [
  { table: "events", time: "t.occurred_at", days: EVENT_RETENTION_DAYS },
  // `hour` is 'YYYY-MM-DDTHH': an hour bucket goes once its start is past the cutoff.
  { table: "event_counters", time: "t.hour", days: COUNTER_RETENTION_DAYS },
  // Minute rows are 'YYYY-MM-DDTHH:MM'; day rows and markers 'day:YYYY-MM-DD[:...]' compare by their date. A project
  // keeps a handful of these rows, all read through the primary key's project_id prefix.
  { table: "rate_limits", time: "CASE WHEN t.minute >= 'day:' THEN substr(t.minute, 5) ELSE t.minute END", days: RATE_LIMIT_RETENTION_DAYS },
];

/**
 * The DELETE of one chunk (?1 cutoff, ?2 chunk size): projects drive the loop (CROSS JOIN keeps them outer), so each
 * project costs one index seek and only expired rows are read.
 */
export function purgeChunkSql(step: PurgeStep): string {
  return `DELETE FROM ${step.table} WHERE rowid IN (
    SELECT t.rowid FROM projects p CROSS JOIN ${step.table} t ON t.project_id = p.id WHERE ${step.time} < ?1 LIMIT ?2)`;
}

export interface PurgeResult {
  table: string;
  deleted: number;
  /** False when the step used all its chunks, so expired rows may be left for the next run. */
  done: boolean;
}

/**
 * Deletes expired rows in chunks of `chunkRows`, giving each step an equal share of `maxChunks` DELETE statements
 * (at least one), so a run is bounded whatever the backlog and however many steps there are; rows left over are
 * deleted by the next runs. Statements run one at a time and each commits on its own.
 */
export async function purgeExpired(
  db: D1Database,
  now: Date,
  steps: readonly PurgeStep[] = PURGE_STEPS,
  { chunkRows = PURGE_CHUNK_ROWS, maxChunks = PURGE_MAX_CHUNKS_PER_RUN }: { chunkRows?: number; maxChunks?: number } = {},
): Promise<PurgeResult[]> {
  const share = Math.max(1, Math.floor(maxChunks / steps.length));
  const results: PurgeResult[] = [];
  for (const step of steps) {
    const cutoff = new Date(now.getTime() - step.days * 86_400_000).toISOString();
    const sql = purgeChunkSql(step);
    let deleted = 0;
    let done = false;
    for (let chunk = 0; chunk < share && !done; chunk++) {
      const changes = (await db.prepare(sql).bind(cutoff, chunkRows).run()).meta.changes ?? 0;
      deleted += changes;
      done = changes < chunkRows;
    }
    results.push({ table: step.table, deleted, done });
  }
  return results;
}
