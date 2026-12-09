import { normalizeEventName } from "../lib/names";
import { severityFromRank, type Severity } from "../lib/severity";
import { hourBucket, parseWindow } from "../lib/time";
import type { GroupsQueryInput } from "../schemas";
import { BROWSER_ORIGIN, type EventSource } from "./browser-events";
import { requireProjectRow } from "./projects";

const DEFAULT_LIMIT = 20;

export interface Group {
  fingerprint: string;
  project: string;
  service: string;
  component: string;
  component_description: string | null;
  component_paths: string[];
  documented: boolean;
  type: string;
  environment: string | null;
  severity_max: Severity;
  message: string;
  count_in_window: number;
  count_prev_window: number;
  first_seen: string;
  last_seen: string;
  is_new: boolean;
  sample_event_id: string | null;
  /** The sample event's source ("browser" when browser-relayed); null without a sample. */
  sample_source: EventSource | null;
}

export interface GroupsResult {
  window: { since: string; until: string; hours: number; granularity: "hour" };
  total_in_window: number;
  truncated: boolean;
  groups: Group[];
}

interface GroupRow {
  fingerprint: string;
  project: string;
  service: string;
  component: string;
  type: string;
  environment: string | null;
  message: string;
  severity_rank: number;
  count_in_window: number;
  count_prev_window: number;
  first_seen: string;
  last_seen: string;
  description: string | null;
  paths: string | null;
  documented: number | null;
  sample_event_id: string | null;
  sample_origin: unknown;
  total: number;
  ngroups: number;
}

export function parsePaths(raw: string | null): string[] {
  try {
    const v: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export async function listGroups(db: D1Database, q: GroupsQueryInput): Promise<GroupsResult> {
  const window = parseWindow(q.since, q.until);
  const sinceMs = Date.parse(window.since);
  const prevSince = new Date(sinceMs - (Date.parse(window.until) - sinceMs)).toISOString();
  const lo = hourBucket(window.since);
  const hi = hourBucket(window.until);
  const prevLo = hourBucket(prevSince);

  const filter: string[] = [];
  const filterArgs: string[] = [];
  if (q.project !== undefined) {
    filter.push("project_id = ?");
    filterArgs.push((await requireProjectRow(db, q.project)).id);
  } else {
    // Keeps the (project_id, hour) index in play when no project is given.
    filter.push("project_id IN (SELECT id FROM projects)");
  }
  for (const key of ["service", "component", "environment"] as const) {
    const v = q[key];
    if (v !== undefined) {
      filter.push(`${key} = ?`);
      // Names are stored normalized, so filters are normalized the same way.
      filterArgs.push(key === "environment" ? v : normalizeEventName(v));
    }
  }
  const and = filter.map((f) => ` AND ${f}`).join("");
  const limit = q.limit ?? DEFAULT_LIMIT;

  // One pass over the window rows: per-fingerprint totals, then window aggregates (total, group count)
  // computed before LIMIT, so the correlated subqueries below run for at most `limit` fingerprints.
  const { results } = await db
    .prepare(
      `WITH agg AS (
         SELECT fingerprint, SUM(count) AS cnt, MAX(severity_rank) AS sev
         FROM event_counters WHERE hour >= ? AND hour <= ?${and}
         GROUP BY fingerprint
       ),
       win AS (
         SELECT fingerprint, cnt, sev, SUM(cnt) OVER () AS total, COUNT(*) OVER () AS ngroups
         FROM agg ORDER BY sev DESC, cnt DESC, fingerprint LIMIT ?
       )
       SELECT w.fingerprint, p.slug AS project, l.service, l.component, l.type, l.environment, l.message,
         w.sev AS severity_rank, w.cnt AS count_in_window, w.total, w.ngroups,
         (SELECT COALESCE(SUM(count), 0) FROM event_counters pc
            WHERE pc.fingerprint = w.fingerprint AND pc.hour >= ? AND pc.hour < ?) AS count_prev_window,
         (SELECT first_at FROM event_counters a WHERE a.fingerprint = w.fingerprint ORDER BY hour ASC LIMIT 1) AS first_seen,
         l.last_at AS last_seen,
         cm.description, cm.paths, cm.documented,
         s.id AS sample_event_id,
         CASE WHEN json_valid(s.metadata) THEN json_extract(s.metadata, '$.origin') END AS sample_origin
       FROM win w
       JOIN event_counters l ON l.fingerprint = w.fingerprint
         AND l.hour = (SELECT MAX(hour) FROM event_counters m WHERE m.fingerprint = w.fingerprint AND m.hour <= ?)
       JOIN projects p ON p.id = l.project_id
       LEFT JOIN components cm ON cm.project_id = l.project_id AND cm.service = l.service AND cm.component = l.component
       LEFT JOIN events s ON s.id = (SELECT id FROM events ev WHERE ev.fingerprint = w.fingerprint AND ev.occurred_at <= ?
            ORDER BY ev.occurred_at DESC, ev.id DESC LIMIT 1)
       ORDER BY w.sev DESC, w.cnt DESC, w.fingerprint`,
    )
    .bind(lo, hi, ...filterArgs, limit, prevLo, lo, hi, window.until)
    .all<GroupRow>();

  const groups: Group[] = results.map((r) => ({
    fingerprint: r.fingerprint,
    project: r.project,
    service: r.service,
    component: r.component,
    component_description: r.description,
    component_paths: parsePaths(r.paths),
    documented: r.documented === 1,
    type: r.type,
    environment: r.environment,
    severity_max: severityFromRank(r.severity_rank),
    message: r.message,
    count_in_window: r.count_in_window,
    count_prev_window: r.count_prev_window,
    first_seen: r.first_seen,
    last_seen: r.last_seen,
    is_new: r.first_seen >= window.since,
    sample_event_id: r.sample_event_id,
    sample_source: r.sample_event_id === null ? null : r.sample_origin === BROWSER_ORIGIN ? "browser" : "server",
  }));

  return {
    window: { ...window, granularity: "hour" },
    total_in_window: results[0]?.total ?? 0,
    truncated: (results[0]?.ngroups ?? 0) > limit,
    groups,
  };
}
