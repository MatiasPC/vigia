import { DAILY_EVENT_BUDGET, RATE_LIMIT_PER_MINUTE } from "../config";
import { minuteBucket } from "../lib/time";

export type RateLimitDecision =
  | { ok: true }
  | {
      ok: false;
      limit: "minute" | "day";
      retryAfterSeconds: number;
      /** True for the one refusal that ran the project's budget out today (it should tell someone). */
      firstOverBudget: boolean;
    };

// rate_limits rows per project: one per minute (`YYYY-MM-DDTHH:MM`), folded on the first accepted request of
// the next minute into `day:YYYY-MM-DD`; `day:YYYY-MM-DD:over` marks the day the budget ran out, so refusals
// stick until 00:00 UTC. Day total = day row + today's unfolded minute rows, so folding never changes it.
// Bind order shared by both statements: ?1 project, ?2 minute, ?3 day row, ?4/?5 today's minute range, ?6 marker.
const MINUTE_COUNT = "COALESCE((SELECT count FROM rate_limits WHERE project_id = ?1 AND minute = ?2), 0)";
const DAY_COUNT = `(COALESCE((SELECT count FROM rate_limits WHERE project_id = ?1 AND minute = ?3), 0)
  + COALESCE((SELECT SUM(count) FROM rate_limits WHERE project_id = ?1 AND minute >= ?4 AND minute < ?5), 0))`;
const OVER = "EXISTS (SELECT 1 FROM rate_limits WHERE project_id = ?1 AND minute = ?6)";

// Per-isolate memory of refusals, so a storm is answered without touching D1. An optimisation only: it holds
// a project only while D1 would refuse every request too (a full minute, a closed day), and a fresh isolate asks D1.
const refusedMinute = new Map<string, string>(); // project id -> minute bucket
const refusedDay = new Map<string, string>(); // project id -> UTC day

function refusal(limit: "minute" | "day", now: Date, firstOverBudget = false): RateLimitDecision {
  const retryAfterSeconds =
    limit === "minute"
      ? Math.max(1, 60 - now.getUTCSeconds())
      : Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000));
  return { ok: false, limit, retryAfterSeconds, firstOverBudget };
}

/**
 * Counts `n` events against the project's per-minute limit and daily budget. A refused request writes nothing
 * (its events are not counted), except the single marker row of the refusal that runs the budget out.
 */
export async function consumeRateLimit(db: D1Database, projectId: string, n: number, now: Date): Promise<RateLimitDecision> {
  const iso = now.toISOString();
  const minute = minuteBucket(iso);
  const day = iso.slice(0, 10);
  if (refusedDay.get(projectId) === day) return refusal("day", now);
  if (refusedMinute.get(projectId) === minute) return refusal("minute", now);

  const keys = [projectId, minute, `day:${day}`, `${day}T00:00`, `${day}T24:00`, `day:${day}:over`];
  const [state, taken] = await db.batch<Record<string, number>>([
    db.prepare(`SELECT ${MINUTE_COUNT} AS minute_count, ${DAY_COUNT} AS day_count, ${OVER} AS over`).bind(...keys),
    db
      .prepare(
        `INSERT INTO rate_limits (project_id, minute, count)
         SELECT ?1, ?2, ?7 WHERE ${MINUTE_COUNT} + ?7 <= ?8 AND ${DAY_COUNT} + ?7 <= ?9 AND NOT ${OVER}
         ON CONFLICT(project_id, minute) DO UPDATE SET count = count + excluded.count
         RETURNING count`,
      )
      .bind(...keys, n, RATE_LIMIT_PER_MINUTE, DAILY_EVENT_BUDGET),
  ]);

  const count = taken?.results[0]?.count;
  if (count !== undefined) {
    if (count === n) await foldClosedMinutes(db, projectId, minute, day);
    return { ok: true };
  }

  const s = state?.results[0];
  if (s?.over || (s?.day_count ?? 0) + n > DAILY_EVENT_BUDGET) {
    refusedDay.set(projectId, day);
    return refusal("day", now, !s?.over && (await claimOverMarker(db, projectId, `day:${day}:over`)));
  }
  // A batch that does not fit leaves room for a smaller one: remember only a full minute.
  if ((s?.minute_count ?? 0) >= RATE_LIMIT_PER_MINUTE) refusedMinute.set(projectId, minute);
  return refusal("minute", now);
}

/** First request of a minute: today's closed minutes go into the day row; closed minutes and past days are dropped. */
async function foldClosedMinutes(db: D1Database, projectId: string, minute: string, day: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO rate_limits (project_id, minute, count)
         SELECT project_id, ?2, SUM(count) FROM rate_limits WHERE project_id = ?1 AND minute >= ?3 AND minute < ?4
         GROUP BY project_id
         ON CONFLICT(project_id, minute) DO UPDATE SET count = count + excluded.count`,
      )
      .bind(projectId, `day:${day}`, `${day}T00:00`, minute),
    db
      .prepare("DELETE FROM rate_limits WHERE project_id = ?1 AND (minute < ?2 OR (minute >= 'day:' AND minute < ?3))")
      .bind(projectId, minute, `day:${day}`),
  ]);
}

/** True only for the request that creates today's marker, so the budget alert is written once per day. */
async function claimOverMarker(db: D1Database, projectId: string, key: string): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (project_id, minute, count) VALUES (?, ?, 1)
       ON CONFLICT(project_id, minute) DO NOTHING RETURNING count`,
    )
    .bind(projectId, key)
    .first();
  return row !== null;
}
