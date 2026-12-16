import { ApiError, clip } from "../http/errors";
import { normalizeEventName } from "../lib/names";
import { severityFromRank, type Severity } from "../lib/severity";
import { hourBucket, parseWindow } from "../lib/time";
import type { IssueStatusUpdateInput, IssuesQueryInput } from "../schemas";
import { latestEventByFingerprint, type EventFull } from "./events";
import { parsePaths } from "./groups";
import type { IssueSample } from "./issue-upsert";
import { requireProjectRow } from "./projects";

const DEFAULT_LIMIT = 20;

export interface TriageVerdict {
  verdict: "real" | "noise" | "unclear";
  summary: string;
  created_at: string;
}

/** One analysis in full, as get_issue lists them (newest first). */
export interface TriageEntry extends TriageVerdict {
  cause: string | null;
  next_step: string | null;
  session_url: string | null;
}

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
  /** The latest verdict, even when the issue came back after it (then `triage=pending` matches it). */
  triage: TriageVerdict | null;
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
  triage_verdict: TriageVerdict["verdict"] | null;
  triage_summary: string | null;
  triage_at: string | null;
  total: number;
}

const ORDER: Record<NonNullable<IssuesQueryInput["sort"]>, string> = {
  last_seen: "i.last_seen DESC, i.id",
  count: "count_in_window DESC, i.last_seen DESC, i.id",
  first_seen: "i.first_seen DESC, i.id",
};

/**
 * No current verdict: never analyzed, a regression or escalation since the last one, or an issue the verdict silenced that was hit
 * again after the silence ended. `t` is the issue's latest issue_triage row.
 */
const TRIAGE_PENDING = "(t.id IS NULL OR i.regressed_at > t.created_at OR i.escalated_at > t.created_at OR (i.status = 'open' AND t.ignored_until <= i.last_seen))";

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
  if (q.triage === "pending") filter.push(TRIAGE_PENDING);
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
         i.regression_count, i.claimed_by, i.claim_expires_at,
         t.verdict AS triage_verdict, t.summary AS triage_summary, t.created_at AS triage_at, COUNT(*) OVER () AS total
       FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN cnt c ON c.project_id = i.project_id AND c.fingerprint = i.fingerprint
       LEFT JOIN issue_triage t ON t.rowid = (SELECT MAX(rowid) FROM issue_triage WHERE issue_id = i.id)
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
    triage: r.triage_verdict === null ? null : { verdict: r.triage_verdict, summary: r.triage_summary!, created_at: r.triage_at! },
  }));

  const total = results[0]?.total ?? 0;
  return { window, total, truncated: total > limit, issues };
}

export const ISSUE_NEXT_STEPS =
  "One issue groups every event with the same fingerprint. To investigate: read last_event (or sample, once events are purged after 14 days), open component.paths in the repo, and list more occurrences with GET /api/v1/events?fingerprint=<fingerprint> (MCP: list_events). Claiming and notes are not available yet. When the cause is fixed, change the status with PATCH /api/v1/issues/<id> (MCP: update_issue); otherwise report what you find to the human.";

const TREND_DAYS = 14;
const TRIAGE_SHOWN = 10;
const DAY_MS = 86_400_000;

export interface IssueFull extends Omit<IssueSummary, "count_in_window" | "count_prev_window" | "is_new" | "is_regression" | "triage"> {
  regressed_at: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: string | null;
  resolved_release: string | null;
  ignored_reason: string | null;
  ignored_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface IssueMonitor {
  id: string;
  component: string;
  status: string;
  since: string | null;
  last_seen: string;
}

export interface IssueContext {
  issue: IssueFull;
  component: { description: string | null; paths: string[]; documented: boolean } | null;
  last_event: EventFull | null;
  sample: IssueSample | null;
  trend: { day: string; count: number }[];
  /** Triage verdicts, newest first, at most TRIAGE_SHOWN. */
  triage: TriageEntry[];
  monitors: IssueMonitor[];
  next_steps: string;
}

interface IssueFullRow extends Omit<IssueRow, "count_in_window" | "count_prev_window" | "total" | "created_at" | "triage_verdict" | "triage_summary" | "triage_at"> {
  project_id: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: string | null;
  resolved_release: string | null;
  ignored_reason: string | null;
  ignored_until: string | null;
  created_at: string;
  updated_at: string;
  sample: string | null;
}

function parseSample(raw: string | null): IssueSample | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as IssueSample;
  } catch {
    // corrupt value: treat as absent
  }
  return null;
}

export async function getIssue(db: D1Database, id: string, now: Date = new Date()): Promise<IssueContext> {
  const row = await db
    .prepare(
      `SELECT i.*, p.slug AS project FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?`,
    )
    .bind(id)
    .first<IssueFullRow>();
  if (!row) {
    throw new ApiError(404, "issue_not_found", `No issue with id '${clip(id)}'.`, {
      hint: "Ids come from GET /api/v1/issues (MCP: list_issues)",
    });
  }

  const todayMs = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const days = Array.from({ length: TREND_DAYS }, (_, k) => new Date(todayMs - (TREND_DAYS - 1 - k) * DAY_MS).toISOString().slice(0, 10));

  const [lastEvent, comp, counters, mons, triage] = await Promise.all([
    latestEventByFingerprint(db, row.fingerprint),
    db
      .prepare("SELECT description, paths, documented FROM components WHERE project_id = ? AND service = ? AND component = ?")
      .bind(row.project_id, row.service, row.component)
      .first<{ description: string | null; paths: string | null; documented: number }>(),
    db
      .prepare(
        `SELECT substr(hour, 1, 10) AS day, SUM(count) AS count FROM event_counters
         WHERE project_id = ? AND fingerprint = ? AND hour >= ? GROUP BY day`,
      )
      .bind(row.project_id, row.fingerprint, days[0]!)
      .all<{ day: string; count: number }>(),
    db
      .prepare(
        `SELECT id, component, status, last_seen, regressed_at, first_seen, resolved_at FROM issues
         WHERE project_id = ? AND service = 'uptime' ORDER BY component, id`,
      )
      .bind(row.project_id)
      .all<{ id: string; component: string; status: string; last_seen: string; regressed_at: string | null; first_seen: string; resolved_at: string | null }>(),
    db
      .prepare("SELECT verdict, summary, cause, next_step, session_url, created_at FROM issue_triage WHERE issue_id = ? ORDER BY rowid DESC LIMIT ?")
      .bind(row.id, TRIAGE_SHOWN)
      .all<TriageEntry>(),
  ]);

  const byDay = new Map(counters.results.map((r) => [r.day, r.count]));
  const issue: IssueFull = {
    id: row.id,
    project: row.project,
    fingerprint: row.fingerprint,
    title: row.title,
    status: row.status,
    severity: severityFromRank(row.severity_rank),
    service: row.service,
    component: row.component,
    environment: row.environment,
    source: row.source === "browser" ? "browser" : "server",
    event_count: row.event_count,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
    first_release: row.first_release,
    last_release: row.last_release,
    regression_count: row.regression_count,
    claim:
      row.claimed_by !== null && row.claim_expires_at !== null && row.claim_expires_at > now.toISOString()
        ? { agent: row.claimed_by, expires_at: row.claim_expires_at }
        : null,
    regressed_at: row.regressed_at,
    resolved_at: row.resolved_at,
    resolved_by: row.resolved_by,
    resolution: row.resolution,
    resolved_release: row.resolved_release,
    ignored_reason: row.ignored_reason,
    ignored_until: row.ignored_until,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };

  return {
    issue,
    component: comp ? { description: comp.description, paths: parsePaths(comp.paths), documented: comp.documented === 1 } : null,
    last_event: lastEvent,
    sample: lastEvent === null ? parseSample(row.sample) : null,
    trend: days.map((day) => ({ day, count: byDay.get(day) ?? 0 })),
    triage: triage.results,
    monitors: mons.results.map((m) => ({
      id: m.id,
      component: m.component,
      status: m.status,
      since: m.status === "open" ? (m.regressed_at ?? m.first_seen) : m.status === "resolved" ? m.resolved_at : null,
      last_seen: m.last_seen,
    })),
    next_steps: ISSUE_NEXT_STEPS,
  };
}

const DURATION_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

const STATUS_SQL: Record<IssueStatusUpdateInput["status"], string> = {
  resolved: `status = 'resolved', resolved_at = ?2, resolved_by = 'agent', resolution = ?3, resolved_release = last_release,
    ignored_reason = NULL, ignored_until = NULL`,
  ignored: `status = 'ignored', ignored_reason = ?3, ignored_until = ?4,
    resolved_at = NULL, resolved_by = NULL, resolution = NULL, resolved_release = NULL`,
  open: `status = 'open', resolved_at = NULL, resolved_by = NULL, resolution = NULL, resolved_release = NULL,
    ignored_reason = NULL, ignored_until = NULL`,
};

/** Changes an issue's status in one UPDATE and returns it as getIssue does. Counts and regression fields are left alone. */
export async function updateIssueStatus(db: D1Database, id: string, input: IssueStatusUpdateInput, nowIso: string): Promise<IssueContext> {
  let until: string | null = null;
  if (input.status === "ignored" && input.ignore_for !== undefined) {
    const m = /^(\d+)([mhd])$/.exec(input.ignore_for)!;
    until = new Date(Date.parse(nowIso) + Number(m[1]) * DURATION_MS[m[2]!]!).toISOString();
  }
  const sets = STATUS_SQL[input.status];
  const stmt = db.prepare(`UPDATE issues SET ${sets}, updated_at = ?2 WHERE id = ?1 RETURNING id`);
  const bound =
    input.status === "open" ? stmt.bind(id, nowIso) : input.status === "resolved" ? stmt.bind(id, nowIso, input.reason ?? null) : stmt.bind(id, nowIso, input.reason ?? null, until);
  const updated = await bound.first();
  // Unknown id: getIssue throws the 404.
  return getIssue(db, id, new Date(updated ? nowIso : Date.now()));
}
