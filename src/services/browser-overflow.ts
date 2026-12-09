import { BROWSER_NEW_ISSUES_PER_DAY, RESERVED_SERVICE } from "../config";
import { fingerprint } from "../lib/fingerprint";
import type { IssueEvent } from "./issue-upsert";

export const BROWSER_OVERFLOW_COMPONENT = "browser-overflow";
export const BROWSER_OVERFLOW_TITLE = "Desborde de errores del navegador";

/**
 * Caps the browser issues a project opens per UTC day at BROWSER_NEW_ISSUES_PER_DAY: browser fingerprints that are new
 * beyond the cap (in order of first appearance) are rewritten, event by event, to the project's overflow fingerprint
 * (one overflow issue per project and environment) and flagged `overflow`. Known fingerprints are never touched.
 * One D1 query, and none when the request has no browser events. Two concurrent requests may overshoot the cap by a few
 * issues: accepted, the cap is a spam bound and not an exact quota.
 */
export async function capBrowserIssues(
  db: D1Database,
  projectId: string,
  events: (IssueEvent & { fingerprint: string; overflow: boolean })[],
  now: Date,
): Promise<void> {
  const browserFps = [...new Set(events.filter((e) => e.browser).map((e) => e.fingerprint))];
  if (browserFps.length === 0) return;
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const { results } = await db
    .prepare(
      `SELECT NULL AS fingerprint, COUNT(*) AS today FROM issues WHERE project_id = ?1 AND source = 'browser' AND created_at >= ?2
       UNION ALL
       SELECT fingerprint, NULL AS today FROM issues WHERE project_id = ?1 AND fingerprint IN (SELECT value FROM json_each(?3))`,
    )
    .bind(projectId, dayStart, JSON.stringify(browserFps))
    .all<{ fingerprint: string | null; today: number | null }>();
  let today = 0;
  const known = new Set<string>();
  for (const r of results) {
    if (r.fingerprint === null) today = r.today ?? 0;
    else known.add(r.fingerprint);
  }
  let allowance = Math.max(0, BROWSER_NEW_ISSUES_PER_DAY - today);
  const over = new Set<string>();
  for (const fp of browserFps) {
    if (known.has(fp)) continue;
    if (allowance > 0) allowance--;
    else over.add(fp);
  }
  if (over.size === 0) return;
  const overflowFp = new Map<string, string>();
  for (const e of events) {
    if (!e.browser || !over.has(e.fingerprint)) continue;
    const env = e.environment ?? "";
    let fp = overflowFp.get(env);
    if (fp === undefined) {
      fp = await fingerprint({
        projectId,
        environment: e.environment,
        service: RESERVED_SERVICE,
        component: BROWSER_OVERFLOW_COMPONENT,
        type: "error",
        message: BROWSER_OVERFLOW_TITLE,
      });
      overflowFp.set(env, fp);
    }
    e.fingerprint = fp;
    e.overflow = true;
  }
}
