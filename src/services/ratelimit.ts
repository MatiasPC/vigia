import { RATE_LIMIT_EVENTS_PER_MINUTE } from "../config";
import { minuteBucket } from "../lib/time";

const KEEP_MS = 10 * 60_000;

/** Adds `n` to the project's per-minute counter; `ok` is false once the minute total passes the limit. */
export async function consumeRateLimit(
  db: D1Database,
  projectId: string,
  n: number,
  now: Date,
): Promise<{ ok: boolean; retryAfterSeconds: number }> {
  const minute = minuteBucket(now.toISOString());
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (project_id, minute, count) VALUES (?, ?, ?)
       ON CONFLICT(project_id, minute) DO UPDATE SET count = count + excluded.count
       RETURNING count`,
    )
    .bind(projectId, minute, n)
    .first<{ count: number }>();
  const total = row?.count ?? n;
  if (total === n) {
    await db
      .prepare("DELETE FROM rate_limits WHERE project_id = ? AND minute < ?")
      .bind(projectId, minuteBucket(new Date(now.getTime() - KEEP_MS).toISOString()))
      .run();
  }
  return { ok: total <= RATE_LIMIT_EVENTS_PER_MINUTE, retryAfterSeconds: Math.max(1, 60 - now.getUTCSeconds()) };
}
