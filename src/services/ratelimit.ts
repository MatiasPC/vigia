import { BROWSER_DAILY_BUDGET, BROWSER_RATE_LIMIT_PER_MINUTE, DAILY_EVENT_BUDGET, HUB_DAILY_EVENTS_DEFAULT, RATE_LIMIT_PER_MINUTE } from "../config";
import { minuteBucket } from "../lib/time";
import { claimHubOver, hubEventsSql, hubOverSql } from "./hub-budget";

/**
 * Which limit refused: the hub's day (all projects together), the project's minute or day, or the browser-relayed
 * events' own minute or day.
 */
export type LimitKind = "hub_day" | "minute" | "day" | "browser_minute" | "browser_day";

export type RateLimitDecision =
  | { ok: true }
  | {
      ok: false;
      limit: LimitKind;
      retryAfterSeconds: number;
      /** True for the one refusal that ran this day budget (hub, project or browser) out today (it should tell someone). */
      firstOverBudget: boolean;
    };

// rate_limits rows per project: one per minute (`YYYY-MM-DDTHH:MM`), folded on the first accepted request of
// the next minute into `day:YYYY-MM-DD`; `day:YYYY-MM-DD:over` marks the day the budget ran out, so refusals
// stick until 00:00 UTC. Day total = day row + today's unfolded minute rows, so folding never changes it.
// Each row's `browser` column counts the browser-relayed events among its `count` (they spend both budgets), and
// `day:YYYY-MM-DD:browser-over` marks the day the browser budget ran out. The day row's `stored_bytes` sums the bytes
// of the events stored that day (services/ingest.ts caps it); the fold never touches it.
// The hub's day total lives in hub_usage (one `events` row per UTC day, all projects); `over` marks the day it ran out.
// Bind order shared by the state read and the insert: ?1 project, ?2 minute, ?3 day row, ?4/?5 today's minute range, ?6 marker,
// ?7 browser marker, ?8 UTC day.
const MINUTE_COUNT = "COALESCE((SELECT count FROM rate_limits WHERE project_id = ?1 AND minute = ?2), 0)";
const DAY_COUNT = `(COALESCE((SELECT count FROM rate_limits WHERE project_id = ?1 AND minute = ?3), 0)
  + COALESCE((SELECT SUM(count) FROM rate_limits WHERE project_id = ?1 AND minute >= ?4 AND minute < ?5), 0))`;
const OVER = "EXISTS (SELECT 1 FROM rate_limits WHERE project_id = ?1 AND minute = ?6)";
const BROWSER_MINUTE = "COALESCE((SELECT browser FROM rate_limits WHERE project_id = ?1 AND minute = ?2), 0)";
const BROWSER_DAY = `(COALESCE((SELECT browser FROM rate_limits WHERE project_id = ?1 AND minute = ?3), 0)
  + COALESCE((SELECT SUM(browser) FROM rate_limits WHERE project_id = ?1 AND minute >= ?4 AND minute < ?5), 0))`;
const BROWSER_OVER = "EXISTS (SELECT 1 FROM rate_limits WHERE project_id = ?1 AND minute = ?7)";
const HUB_EVENTS = hubEventsSql("?8");
const HUB_OVER = hubOverSql("?8");

// Per-isolate memory of refusals, so a storm is answered without touching D1. An optimisation only: it holds
// a project only while D1 would refuse every request too (a full minute, a closed day), and a fresh isolate asks D1.
// The browser maps refuse only requests that carry browser events.
const refusedMinute = new Map<string, string>(); // project id -> minute bucket
const refusedDay = new Map<string, string>(); // project id -> UTC day
const refusedBrowserMinute = new Map<string, string>();
const refusedBrowserDay = new Map<string, string>();
// The hub's day, remembered only once its total reached the budget (no batch fits until 00:00 UTC), with that budget:
// a request checked against a budget no larger than it is refused too.
let refusedHubDay: { day: string; budget: number } | undefined;

function refusal(limit: LimitKind, now: Date, firstOverBudget = false): RateLimitDecision {
  const retryAfterSeconds =
    limit === "minute" || limit === "browser_minute"
      ? Math.max(1, 60 - now.getUTCSeconds())
      : Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000));
  return { ok: false, limit, retryAfterSeconds, firstOverBudget };
}

/** The key of a project's day row for the UTC day of `now` (it also tracks the day's stored event bytes). */
export const dayRowKey = (now: Date) => `day:${now.toISOString().slice(0, 10)}`;

/**
 * Counts `n` events, `browser` of them browser-relayed, against the hub's daily budget `hubBudget` (all projects
 * together), the project's per-minute limit and daily budget and the browser events' own (all must fit). A refused
 * request writes nothing (its events are not counted), except the single marker row of the refusal that runs a day
 * budget out. When several limits refuse, the one that lasts longest is reported: hub day, project day, browser day,
 * project minute, browser minute. With `claimOver` false (the test event) a refusal never claims a once-a-day over
 * marker nor is remembered, so a real request still raises that day's alert.
 */
export async function consumeRateLimit(
  db: D1Database,
  projectId: string,
  n: number,
  now: Date,
  browser = 0,
  hubBudget: number = HUB_DAILY_EVENTS_DEFAULT,
  claimOver = true,
): Promise<RateLimitDecision> {
  const iso = now.toISOString();
  const minute = minuteBucket(iso);
  const day = iso.slice(0, 10);
  if (refusedHubDay?.day === day && hubBudget <= refusedHubDay.budget) return refusal("hub_day", now);
  if (refusedDay.get(projectId) === day) return refusal("day", now);
  if (browser > 0 && refusedBrowserDay.get(projectId) === day) return refusal("browser_day", now);
  if (refusedMinute.get(projectId) === minute) return refusal("minute", now);
  if (browser > 0 && refusedBrowserMinute.get(projectId) === minute) return refusal("browser_minute", now);

  const keys = [projectId, minute, dayRowKey(now), `${day}T00:00`, `${day}T24:00`, `day:${day}:over`, `day:${day}:browser-over`, day];
  const [state, taken] = await db.batch<Record<string, number>>([
    db
      .prepare(
        `SELECT ${MINUTE_COUNT} AS minute_count, ${DAY_COUNT} AS day_count, ${OVER} AS over,
           ${BROWSER_MINUTE} AS browser_minute, ${BROWSER_DAY} AS browser_day, ${BROWSER_OVER} AS browser_over,
           ${HUB_EVENTS} AS hub_count, ${HUB_OVER} AS hub_over`,
      )
      .bind(...keys),
    db
      .prepare(
        `INSERT INTO rate_limits (project_id, minute, count, browser)
         SELECT ?1, ?2, ?9, ?12 WHERE ${HUB_EVENTS} + ?9 <= ?15
           AND ${MINUTE_COUNT} + ?9 <= ?10 AND ${DAY_COUNT} + ?9 <= ?11 AND NOT ${OVER}
           AND (?12 = 0 OR (${BROWSER_MINUTE} + ?12 <= ?13 AND ${BROWSER_DAY} + ?12 <= ?14 AND NOT ${BROWSER_OVER}))
         ON CONFLICT(project_id, minute) DO UPDATE SET count = count + excluded.count, browser = browser + excluded.browser
         RETURNING count`,
      )
      .bind(...keys, n, RATE_LIMIT_PER_MINUTE, DAILY_EVENT_BUDGET, browser, BROWSER_RATE_LIMIT_PER_MINUTE, BROWSER_DAILY_BUDGET, hubBudget),
    // Counts the events toward the hub's day only if the insert above went through: changes() is the row count of
    // the batch's previous statement (0 when its WHERE refused). hub_usage is untouched until here, so the hub
    // condition re-checked on it is the very one the insert saw.
    // WARNING: this must stay the statement right after the project insert. Never put a statement between the two:
    // changes() would then report that statement instead. If changes() ever misreports, the two directions differ:
    // overcounting (a refused request counted) only leaves the hub's counter conservative, but undercounting (an
    // accepted request not counted) lets accepted events pass the hub budget unseen.
    db
      .prepare(
        `INSERT INTO hub_usage (day, key, count)
         SELECT ?1, 'events', ?2 WHERE changes() > 0 AND ${hubEventsSql("?1")} + ?2 <= ?3
         ON CONFLICT(day, key) DO UPDATE SET count = count + excluded.count`,
      )
      .bind(day, n, hubBudget),
  ]);

  const count = taken?.results[0]?.count;
  if (count !== undefined) {
    if (count === n) await foldClosedMinutes(db, projectId, minute, day);
    return { ok: true };
  }

  // The state read and the refused insert ran in one transaction, so the state says which limit refused.
  const s = state?.results[0];
  if ((s?.hub_count ?? 0) + n > hubBudget) {
    // The alert is claimed only once the budget is truly spent (no room for even one event); a batch merely larger
    // than what remains is refused without it. The memory below skips claims, so it is set only when one was possible.
    const exhausted = (s?.hub_count ?? 0) >= hubBudget;
    if (exhausted && claimOver) refusedHubDay = { day, budget: hubBudget };
    return refusal("hub_day", now, claimOver && exhausted && !s?.hub_over && (await claimHubOver(db, day)));
  }
  if (s?.over || (s?.day_count ?? 0) + n > DAILY_EVENT_BUDGET) {
    if (claimOver) refusedDay.set(projectId, day);
    return refusal("day", now, claimOver && !s?.over && (await claimOverMarker(db, projectId, keys[5]!)));
  }
  if (browser > 0 && (s?.browser_over || (s?.browser_day ?? 0) + browser > BROWSER_DAILY_BUDGET)) {
    if (claimOver) refusedBrowserDay.set(projectId, day);
    return refusal("browser_day", now, claimOver && !s?.browser_over && (await claimOverMarker(db, projectId, keys[6]!)));
  }
  // A batch that does not fit leaves room for a smaller one: remember only a full minute.
  if (browser > 0 && (s?.minute_count ?? 0) + n <= RATE_LIMIT_PER_MINUTE) {
    if ((s?.browser_minute ?? 0) >= BROWSER_RATE_LIMIT_PER_MINUTE) refusedBrowserMinute.set(projectId, minute);
    return refusal("browser_minute", now);
  }
  if ((s?.minute_count ?? 0) >= RATE_LIMIT_PER_MINUTE) refusedMinute.set(projectId, minute);
  return refusal("minute", now);
}

/** First request of a minute: today's closed minutes go into the day row; closed minutes and past days are dropped. */
async function foldClosedMinutes(db: D1Database, projectId: string, minute: string, day: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO rate_limits (project_id, minute, count, browser)
         SELECT project_id, ?2, SUM(count), SUM(browser) FROM rate_limits WHERE project_id = ?1 AND minute >= ?3 AND minute < ?4
         GROUP BY project_id
         ON CONFLICT(project_id, minute) DO UPDATE SET count = count + excluded.count, browser = browser + excluded.browser`,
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
