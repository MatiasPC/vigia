import { severityFromRank, type Severity } from "../lib/severity";
import { hourBucket, parseWindow } from "../lib/time";
import type { GroupsQueryInput } from "../schemas";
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
}

function parsePaths(raw: string | null): string[] {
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
  }
  for (const key of ["service", "component", "environment"] as const) {
    const v = q[key];
    if (v !== undefined) {
      filter.push(`${key} = ?`);
      filterArgs.push(v);
    }
  }
  const and = filter.map((f) => ` AND ${f}`).join("");
  const limit = q.limit ?? DEFAULT_LIMIT;

  const totalRow = await db
    .prepare(`SELECT COALESCE(SUM(count), 0) AS n FROM event_counters WHERE hour >= ? AND hour <= ?${and}`)
    .bind(lo, hi, ...filterArgs)
    .first<{ n: number }>();

  const { results } = await db
    .prepare(
      `WITH win AS (
         SELECT fingerprint, SUM(count) AS cnt, MAX(severity_rank) AS sev
         FROM event_counters WHERE hour >= ? AND hour <= ?${and}
         GROUP BY fingerprint
       )
       SELECT w.fingerprint, p.slug AS project, l.service, l.component, l.type, l.environment, l.message,
         w.sev AS severity_rank, w.cnt AS count_in_window,
         (SELECT COALESCE(SUM(count), 0) FROM event_counters pc
            WHERE pc.fingerprint = w.fingerprint AND pc.hour >= ? AND pc.hour < ?) AS count_prev_window,
         (SELECT MIN(first_at) FROM event_counters a WHERE a.fingerprint = w.fingerprint) AS first_seen,
         l.last_at AS last_seen,
         cm.description, cm.paths, cm.documented,
         (SELECT id FROM events ev WHERE ev.fingerprint = w.fingerprint ORDER BY ev.occurred_at DESC, ev.id DESC LIMIT 1) AS sample_event_id
       FROM win w
       JOIN event_counters l ON l.fingerprint = w.fingerprint
         AND l.hour = (SELECT MAX(hour) FROM event_counters m WHERE m.fingerprint = w.fingerprint)
       JOIN projects p ON p.id = l.project_id
       LEFT JOIN components cm ON cm.project_id = l.project_id AND cm.service = l.service AND cm.component = l.component
       ORDER BY w.sev DESC, w.cnt DESC, w.fingerprint
       LIMIT ?`,
    )
    .bind(lo, hi, ...filterArgs, prevLo, lo, limit + 1)
    .all<GroupRow>();

  const groups: Group[] = results.slice(0, limit).map((r) => ({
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
  }));

  return {
    window: { ...window, granularity: "hour" },
    total_in_window: totalRow?.n ?? 0,
    truncated: results.length > limit,
    groups,
  };
}
