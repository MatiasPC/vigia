import {
  ALERT_COUNTER_RETENTION_DAYS,
  COUNTER_RETENTION_DAYS,
  D1_QUERIES_PER_INVOCATION,
  EVENT_RETENTION_DAYS,
  ISSUE_RETENTION_DAYS,
  PURGE_CHUNK_ROWS,
  PURGE_MAX_CHUNKS_PER_RUN,
  PURGE_MAX_ROWS_WRITTEN_PER_RUN,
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
  // An issue goes once nothing has hit it for the retention window; read through issues_project_last_seen.
  { table: "issues", time: "t.last_seen", days: ISSUE_RETENTION_DAYS },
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
  /** False when the step ran out of chunks or of the run's write budget, so expired rows may be left for the next run. */
  done: boolean;
}

export interface PurgeRun {
  /** D1's meta.rows_written summed over the run's DELETEs (rows and, in production, their index entries). */
  rows_written: number;
  /** hub_usage rows deleted (past days of the hub's budget; not a step: the table has no project_id). */
  hub_usage_deleted: number;
  /** alert_counters rows deleted (the notifier's caps; keys start with their UTC date). */
  alert_counters_deleted: number;
  steps: PurgeResult[];
}

/**
 * Deletes hub_usage days that start before the cutoff, the same RATE_LIMIT_RETENTION_DAYS horizon as rate_limits'
 * day rows (`day` is 'YYYY-MM-DD', compared with the cutoff instant as text). At most three rows a day, so one
 * statement deletes them all.
 */
const HUB_USAGE_PURGE_SQL = "DELETE FROM hub_usage WHERE day < ?";

/**
 * Deletes the notifier's counters whose key ('YYYY-MM-DD|browser', 'YYYY-MM-DDTHH|issues') sorts before the
 * ALERT_COUNTER_RETENTION_DAYS cutoff instant. A handful of rows per project and day, so one statement deletes them.
 */
const ALERT_COUNTERS_PURGE_SQL = "DELETE FROM alert_counters WHERE key < ?";

/** The statements every run sends besides its chunks: the hub_usage and alert_counters DELETEs. */
export const PURGE_FIXED_QUERIES = 2;

/**
 * The `maxChunks` a purge may use when `queriesUsed` D1 queries of the invocation are already spent (the cron's monitor
 * pass runs first), so the invocation stays within D1_QUERIES_PER_INVOCATION: at most PURGE_MAX_CHUNKS_PER_RUN, and
 * null (skip the purge; the next day's run catches up) when fewer than one chunk per step fits.
 */
export function purgeChunkBudget(queriesUsed: number, steps: readonly PurgeStep[] = PURGE_STEPS): number | null {
  const fit = Math.min(PURGE_MAX_CHUNKS_PER_RUN, D1_QUERIES_PER_INVOCATION - PURGE_FIXED_QUERIES - queriesUsed);
  return fit >= steps.length ? fit : null;
}

/**
 * Deletes expired rows in chunks of `chunkRows`, giving each step an equal share of `maxChunks` DELETE statements
 * (at least one), and stops the run once D1 reports `maxRowsWritten` rows written, so a run never uses up the daily
 * row-write quota that ingest needs. A chunk asks for no more rows than the budget has left at the highest cost per
 * deleted row measured so far in the run (only a table costlier than any purged before it could overshoot, by less
 * than one chunk). Rows left over are deleted by the next runs. Statements run one at a time; each commits on its own.
 * Before the steps, one DELETE drops past days of hub_usage and one old alert_counters rows; their rows written count
 * toward the run's.
 */
export async function purgeExpired(
  db: D1Database,
  now: Date,
  steps: readonly PurgeStep[] = PURGE_STEPS,
  {
    chunkRows = PURGE_CHUNK_ROWS,
    maxChunks = PURGE_MAX_CHUNKS_PER_RUN,
    maxRowsWritten = PURGE_MAX_ROWS_WRITTEN_PER_RUN,
  }: { chunkRows?: number; maxChunks?: number; maxRowsWritten?: number } = {},
): Promise<PurgeRun> {
  const share = Math.max(1, Math.floor(maxChunks / steps.length));
  const hubCutoff = new Date(now.getTime() - RATE_LIMIT_RETENTION_DAYS * 86_400_000).toISOString();
  const hub = (await db.prepare(HUB_USAGE_PURGE_SQL).bind(hubCutoff).run()).meta;
  const alertCutoff = new Date(now.getTime() - ALERT_COUNTER_RETENTION_DAYS * 86_400_000).toISOString();
  const alerts = (await db.prepare(ALERT_COUNTERS_PURGE_SQL).bind(alertCutoff).run()).meta;
  let written = (hub.rows_written ?? 0) + (alerts.rows_written ?? 0);
  let writesPerRow = 1; // measured: rows written per deleted row, the highest seen in this run
  const results: PurgeResult[] = [];
  for (const step of steps) {
    const cutoff = new Date(now.getTime() - step.days * 86_400_000).toISOString();
    const sql = purgeChunkSql(step);
    let deleted = 0;
    let done = false;
    for (let chunk = 0; chunk < share && !done; chunk++) {
      const limit = Math.min(chunkRows, Math.floor((maxRowsWritten - written) / writesPerRow));
      if (limit < 1) break; // the run's write budget is spent: this step goes on tomorrow
      const { changes = 0, rows_written = 0 } = (await db.prepare(sql).bind(cutoff, limit).run()).meta;
      deleted += changes;
      written += rows_written;
      if (changes > 0) writesPerRow = Math.max(writesPerRow, Math.ceil(rows_written / changes));
      done = changes < limit;
    }
    results.push({ table: step.table, deleted, done });
  }
  return { rows_written: written, hub_usage_deleted: hub.changes ?? 0, alert_counters_deleted: alerts.changes ?? 0, steps: results };
}
