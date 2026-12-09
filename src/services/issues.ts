import { normalizeEventName } from "../lib/names";
import { severityFromRank, type Severity } from "../lib/severity";
import { hourBucket, parseWindow } from "../lib/time";
import type { IssuesQueryInput } from "../schemas";
import { requireProjectRow } from "./projects";

const DEFAULT_LIMIT = 20;

export interface IssueSummary {
  id: string;
  project: string;
  fingerprint: string;
  title: string;
  status: "open" | "resolved" | "ignored";
  severity: Severity;
  service: string;
  component: string;
  environment: string | null;
  source: "browser" | "server";
  count_in_window: number;
  count_prev_window: number;
  event_count: number;
  first_seen: string;
  last_seen: string;
  first_release: string | null;
  last_release: string | null;
  is_new: boolean;
  is_regression: boolean;
  regression_count: number;
  claim: { agent: string; expires_at: string } | null;
}

export interface IssuesResult {
  window: { since: string; until: string; hours: number };
  total: number;
  truncated: boolean;
  issues: IssueSummary[];
}

interface IssueRow {
  id: string;
  project: string;
  fingerprint: string;
  title: string;
  status: IssueSummary["status"];
  severity_rank: number;
  service: string;
  component: string;
  environment: string | null;
  source: string;
  count_in_window: number;
  count_prev_window: number;
  event_count: number;
  first_seen: string;
  last_seen: string;
  first_release: string | null;
  last_release: string | null;
  created_at: string;
  regressed_at: string | null;
  regression_count: number;
  claimed_by: string | null;
  claim_expires_at: string | null;
  total: number;
}

const ORDER: Record<NonNullable<IssuesQueryInput["sort"]>, string> = {
  last_seen: "i.last_seen DESC, i.id",
  count: "count_in_window DESC, i.last_seen DESC, i.id",
  first_seen: "i.first_seen DESC, i.id",
};

export async function listIssues(db: D1Database, q: IssuesQueryInput, now: Date = new Date()): Promise<IssuesResult> {
  const window = parseWindow(q.since, undefined, now);
  const sinceMs = Date.parse(window.since);
  const prevSince = new Date(sinceMs - (Date.parse(window.until) - sinceMs)).toISOString();
  const lo = hourBucket(window.since);
  const hi = hourBucket(window.until);
  const prevLo = hourBucket(prevSince);

  const filter: string[] = ["i.last_seen >= ?"];
  const filterArgs: string[] = [window.since];
  const counterFilter: string[] = [];
  const counterArgs: string[] = [];
  if (q.project !== undefined) {
    const id = (await requireProjectRow(db, q.project)).id;
    filter.push("i.project_id = ?");
    filterArgs.push(id);
    counterFilter.push("project_id = ?");
    counterArgs.push(id);
  } else {
    filter.push("i.project_id IN (SELECT id FROM projects)");
    counterFilter.push("project_id IN (SELECT id FROM projects)");
  }
  const status = q.status ?? "open";
  if (status !== "all") {
    filter.push("i.status = ?");
    filterArgs.push(status);
  }
  for (const key of ["service", "component", "environment"] as const) {
    const v = q[key];
    if (v !== undefined) {
      filter.push(`i.${key} = ?`);
      // Names are stored normalized, so filters are normalized the same way.
      filterArgs.push(key === "environment" ? v : normalizeEventName(v));
    }
  }
  const limit = q.limit ?? DEFAULT_LIMIT;
  const nowIso = now.toISOString();

  const { results } = await db
    .prepare(
      `WITH cnt AS (
         SELECT project_id, fingerprint,
           SUM(CASE WHEN hour >= ? THEN count ELSE 0 END) AS cur,
           SUM(CASE WHEN hour < ? THEN count ELSE 0 END) AS prev
         FROM event_counters
         WHERE hour >= ? AND hour <= ? AND ${counterFilter.join(" AND ")}
         GROUP BY project_id, fingerprint
       )
       SELECT i.id, p.slug AS project, i.fingerprint, i.title, i.status, i.severity_rank, i.service, i.component,
         i.environment, i.source, COALESCE(c.cur, 0) AS count_in_window, COALESCE(c.prev, 0) AS count_prev_window,
         i.event_count, i.first_seen, i.last_seen, i.first_release, i.last_release, i.created_at, i.regressed_at,
         i.regression_count, i.claimed_by, i.claim_expires_at, COUNT(*) OVER () AS total
       FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN cnt c ON c.project_id = i.project_id AND c.fingerprint = i.fingerprint
       WHERE ${filter.join(" AND ")}
       ORDER BY ${ORDER[q.sort ?? "last_seen"]}
       LIMIT ?`,
    )
    .bind(lo, lo, prevLo, hi, ...counterArgs, ...filterArgs, limit)
    .all<IssueRow>();

  const issues: IssueSummary[] = results.map((r) => ({
    id: r.id,
    project: r.project,
    fingerprint: r.fingerprint,
    title: r.title,
    status: r.status,
    severity: severityFromRank(r.severity_rank),
    service: r.service,
    component: r.component,
    environment: r.environment,
    source: r.source === "browser" ? "browser" : "server",
    count_in_window: r.count_in_window,
    count_prev_window: r.count_prev_window,
    event_count: r.event_count,
    first_seen: r.first_seen,
    last_seen: r.last_seen,
    first_release: r.first_release,
    last_release: r.last_release,
    is_new: r.created_at >= window.since,
    is_regression: r.regressed_at !== null && r.regressed_at >= window.since,
    regression_count: r.regression_count,
    claim:
      r.claimed_by !== null && r.claim_expires_at !== null && r.claim_expires_at > nowIso
        ? { agent: r.claimed_by, expires_at: r.claim_expires_at }
        : null,
  }));

  const total = results[0]?.total ?? 0;
  return { window, total, truncated: total > limit, issues };
}
