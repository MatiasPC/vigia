import { BROWSER_NEW_ISSUES_PER_DAY, RESERVED_SERVICE, SERVER_NEW_ISSUES_PER_DAY } from "../config";
import { fingerprint } from "../lib/fingerprint";
import type { IssueEvent } from "./issue-upsert";

export const BROWSER_OVERFLOW_COMPONENT = "browser-overflow";
export const BROWSER_OVERFLOW_TITLE = "Desborde de errores del navegador";
export const SERVER_OVERFLOW_COMPONENT = "issue-overflow";
export const SERVER_OVERFLOW_TITLE = "Too many new issues today";

type Source = "browser" | "server";

/** The overflow issue of each source: its reserved component and title, and the new issues a project may open per day. */
export const OVERFLOW: Record<Source, { component: string; title: string; perDay: number }> = {
  browser: { component: BROWSER_OVERFLOW_COMPONENT, title: BROWSER_OVERFLOW_TITLE, perDay: BROWSER_NEW_ISSUES_PER_DAY },
  server: { component: SERVER_OVERFLOW_COMPONENT, title: SERVER_OVERFLOW_TITLE, perDay: SERVER_NEW_ISSUES_PER_DAY },
};

/**
 * Caps the issues a project opens per UTC day, separately for browser sources (BROWSER_NEW_ISSUES_PER_DAY) and server
 * sources (SERVER_NEW_ISSUES_PER_DAY): fingerprints that are new beyond their source's cap (in order of first
 * appearance) are rewritten, event by event, to the project's overflow fingerprint (one overflow issue per project,
 * source and environment) and flagged `overflow`. Known fingerprints are never touched. One D1 query. Two concurrent
 * requests may overshoot a cap by a few issues: accepted, the cap is a spam bound and not an exact quota.
 */
export async function capNewIssues(
  db: D1Database,
  projectId: string,
  events: (IssueEvent & { fingerprint: string })[],
  now: Date,
): Promise<void> {
  if (events.length === 0) return;
  const sourceOf = (e: IssueEvent): Source => (e.browser ? "browser" : "server");
  const fps = [...new Set(events.map((e) => e.fingerprint))];
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const { results } = await db
    .prepare(
      `SELECT NULL AS fingerprint, source, COUNT(*) AS today FROM issues WHERE project_id = ?1 AND created_at >= ?2 GROUP BY source
       UNION ALL
       SELECT fingerprint, source, NULL AS today FROM issues WHERE project_id = ?1 AND fingerprint IN (SELECT value FROM json_each(?3))`,
    )
    .bind(projectId, dayStart, JSON.stringify(fps))
    .all<{ fingerprint: string | null; source: Source; today: number | null }>();
  const allowance: Record<Source, number> = { browser: OVERFLOW.browser.perDay, server: OVERFLOW.server.perDay };
  const known = new Set<string>();
  for (const r of results) {
    if (r.fingerprint === null) allowance[r.source] = Math.max(0, OVERFLOW[r.source].perDay - (r.today ?? 0));
    else known.add(r.fingerprint);
  }
  const over = new Set<string>();
  const seen = new Set<string>();
  for (const e of events) {
    if (known.has(e.fingerprint) || seen.has(e.fingerprint)) continue;
    seen.add(e.fingerprint);
    const source = sourceOf(e);
    if (allowance[source] > 0) allowance[source]--;
    else over.add(e.fingerprint);
  }
  if (over.size === 0) return;
  const overflowFp = new Map<string, string>();
  for (const e of events) {
    if (!over.has(e.fingerprint)) continue;
    const source = sourceOf(e);
    const key = `${source}\u0000${e.environment ?? ""}`;
    let fp = overflowFp.get(key);
    if (fp === undefined) {
      fp = await fingerprint({
        projectId,
        environment: e.environment,
        service: RESERVED_SERVICE,
        component: OVERFLOW[source].component,
        type: "error",
        message: OVERFLOW[source].title,
      });
      overflowFp.set(key, fp);
    }
    e.fingerprint = fp;
    e.overflow = source;
  }
}
