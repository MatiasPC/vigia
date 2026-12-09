import { BROWSER_DAILY_BUDGET, DAILY_EVENT_BUDGET, HUB_EXCEPTIONS_PER_DAY, MONITORS_PER_MINUTE } from "../config";
import type { Bindings } from "../env";
import { hubDailyEvents } from "./hub-budget";
import { CHECKS_PER_HOUR_CAPACITY, minuteLoads } from "./monitors";
import { dayRowKey } from "./ratelimit";

export interface Usage {
  day: string;
  hub: { events: number; budget: number; exceptions: number; exceptions_budget: number };
  projects: { slug: string; events: number; budget: number; browser: number; browser_budget: number; stored_bytes: number }[];
  monitors: { active: number; checks_per_hour: number; capacity_per_hour: number; busiest_minute_load: number; capacity_per_minute: number };
  deliveries_today: { delivered: number; failed: number; skipped: number };
}

// A project's day total is its day row plus today's minute rows not folded into it yet (services/ratelimit.ts).
// ?1 day row key, ?2/?3 today's minute range.
const PROJECTS_SQL = `SELECT p.slug,
    COALESCE((SELECT count FROM rate_limits WHERE project_id = p.id AND minute = ?1), 0)
      + COALESCE((SELECT SUM(count) FROM rate_limits WHERE project_id = p.id AND minute >= ?2 AND minute < ?3), 0) AS events,
    COALESCE((SELECT browser FROM rate_limits WHERE project_id = p.id AND minute = ?1), 0)
      + COALESCE((SELECT SUM(browser) FROM rate_limits WHERE project_id = p.id AND minute >= ?2 AND minute < ?3), 0) AS browser,
    COALESCE((SELECT stored_bytes FROM rate_limits WHERE project_id = p.id AND minute = ?1), 0) AS stored_bytes
  FROM projects p ORDER BY p.slug`;

/** Today's (UTC) counters against their limits: the hub's, each project's, the monitors' and the webhook deliveries'. */
export async function getUsage(env: Bindings, now: Date = new Date()): Promise<Usage> {
  const db = env.DB;
  const day = now.toISOString().slice(0, 10);
  const [hub, projects, monitors, deliveries] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT key, count FROM hub_usage WHERE day = ? AND key IN ('events', 'exceptions')").bind(day),
    db.prepare(PROJECTS_SQL).bind(dayRowKey(now), `${day}T00:00`, `${day}T24:00`),
    db.prepare("SELECT interval_minutes, slot FROM monitors WHERE disabled_at IS NULL"),
    db.prepare("SELECT status, COUNT(*) AS n FROM webhook_deliveries WHERE created_at >= ? AND created_at < ? GROUP BY status").bind(day, `${day}T24`),
  ]);
  const hubCount = (key: string) => Number((hub!.results as { key: string; count: number }[]).find((r) => r.key === key)?.count ?? 0);
  const loads = minuteLoads(monitors!.results as { interval_minutes: number; slot: number }[]);
  const delivered = (status: string) => Number((deliveries!.results as { status: string; n: number }[]).find((r) => r.status === status)?.n ?? 0);
  return {
    day,
    hub: { events: hubCount("events"), budget: hubDailyEvents(env), exceptions: hubCount("exceptions"), exceptions_budget: HUB_EXCEPTIONS_PER_DAY },
    projects: (projects!.results as { slug: string; events: number; browser: number; stored_bytes: number }[]).map((p) => ({
      slug: p.slug,
      events: p.events,
      budget: DAILY_EVENT_BUDGET,
      browser: p.browser,
      browser_budget: BROWSER_DAILY_BUDGET,
      stored_bytes: p.stored_bytes,
    })),
    monitors: {
      active: monitors!.results.length,
      checks_per_hour: loads.reduce((n, l) => n + l, 0),
      capacity_per_hour: CHECKS_PER_HOUR_CAPACITY,
      busiest_minute_load: Math.max(0, ...loads),
      capacity_per_minute: MONITORS_PER_MINUTE,
    },
    deliveries_today: { delivered: delivered("delivered"), failed: delivered("failed"), skipped: delivered("skipped") },
  };
}
