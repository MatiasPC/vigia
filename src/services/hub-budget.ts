import { HUB_DAILY_EVENTS_DEFAULT } from "../config";
import type { Bindings } from "../env";

/** The hub's daily event budget: the HUB_DAILY_EVENTS var when it is a positive integer, else the default. */
export function hubDailyEvents(env: Bindings): number {
  const raw = env.HUB_DAILY_EVENTS?.trim() ?? "";
  if (!/^[0-9]+$/.test(raw)) return HUB_DAILY_EVENTS_DEFAULT;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : HUB_DAILY_EVENTS_DEFAULT;
}

/** The hub's day total, all projects: `?` is the UTC day (YYYY-MM-DD). A day without a row counts 0. */
export const hubEventsSql = (dayParam: string) =>
  `COALESCE((SELECT count FROM hub_usage WHERE day = ${dayParam} AND key = 'events'), 0)`;
/** Whether the hub's day budget already ran out (its `over` marker exists). */
export const hubOverSql = (dayParam: string) => `EXISTS (SELECT 1 FROM hub_usage WHERE day = ${dayParam} AND key = 'over')`;

/** True only for the request that creates the day's `over` marker, so the hub budget alert goes out once a day. */
export async function claimHubOver(db: D1Database, day: string): Promise<boolean> {
  const row = await db
    .prepare("INSERT INTO hub_usage (day, key, count) VALUES (?, 'over', 1) ON CONFLICT(day, key) DO NOTHING RETURNING count")
    .bind(day)
    .first();
  return row !== null;
}
