import {
  ISSUE_SAMPLE_MAX_BYTES,
  ISSUE_SAMPLE_STACK_LINES,
  MAX_ISSUE_TITLE_CHARS,
  RESERVED_SERVICE,
  STORED_BYTES_PER_PROJECT_PER_DAY,
} from "../config";
import { normalizeMessage } from "../lib/fingerprint";
import { severityFromRank, severityRank, type Severity } from "../lib/severity";
import { newId } from "../lib/tokens";
import type { IssueTouch } from "./alerts";
import { OVERFLOW } from "./issue-cap";
import { dayRowKey } from "./ratelimit";

/**
 * Latest-event sample kept on the issue row. `last_event_id` may name an event that was counted but not
 * stored (sampling cap or stored-bytes cap) or that was already purged; get_issue then returns the latest
 * stored event instead.
 */
export interface IssueSample {
  last_event_id: string;
  ref: string;
  occurred_at: string;
  release: string | null;
  environment: string | null;
  stack_head: string | null;
  metadata: Record<string, unknown>;
  truncated?: true;
}

export interface IssueEvent {
  id: string;
  ref: string;
  service: string;
  component: string;
  type: string;
  severity: Severity;
  message: string;
  stack: string | null;
  environment: string | null;
  release: string | null;
  metadata: string; // JSON string
  occurredAt: string;
  fingerprint: string;
  browser: boolean;
  /** Which new-issue cap rewrote this event to the overflow issue, if any. */
  overflow: false | "browser" | "server";
}

const encoder = new TextEncoder();
const bytes = (s: string): number => encoder.encode(s).length;

/** JSON sample of one event, at most ISSUE_SAMPLE_MAX_BYTES bytes of UTF-8: metadata is dropped first, then the stack head is trimmed. */
export function buildSample(e: IssueEvent): string {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(e.metadata);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
  } catch {
    // stored metadata is always valid JSON; an unreadable one is simply left out
  }
  const sample: IssueSample = {
    last_event_id: e.id,
    ref: e.ref,
    occurred_at: e.occurredAt,
    release: e.release,
    environment: e.environment,
    stack_head: e.stack === null ? null : e.stack.split("\n").slice(0, ISSUE_SAMPLE_STACK_LINES).join("\n"),
    metadata,
  };
  let json = JSON.stringify(sample);
  if (bytes(json) <= ISSUE_SAMPLE_MAX_BYTES) return json;
  sample.metadata = {};
  sample.truncated = true;
  json = JSON.stringify(sample);
  if (bytes(json) <= ISSUE_SAMPLE_MAX_BYTES || sample.stack_head === null) return json;
  const over = bytes(json) - ISSUE_SAMPLE_MAX_BYTES;
  let head = sample.stack_head;
  // Each char is at most 6 bytes once JSON-escaped, so this converges in a couple of passes.
  while (head.length > 0) {
    head = head.slice(0, Math.max(0, head.length - Math.max(1, Math.ceil(over / 6))));
    sample.stack_head = head;
    json = JSON.stringify(sample);
    if (bytes(json) <= ISSUE_SAMPLE_MAX_BYTES) return json;
  }
  return json;
}

const ESCALATES = "status = 'open' AND excluded.severity_rank >= 3 AND excluded.severity_rank > severity_rank";

/**
 * A resolved issue regresses when some event of the batch happened after the resolution and does not come from the
 * release that was current when it was resolved (a null release never counts as "the same release").
 * ?17 = now, ?18 = JSON [[occurredAt, release|null], ...] of the group's events.
 */
const REGRESSES = `(?17 > issues.resolved_at AND EXISTS (
  SELECT 1 FROM json_each(?18) j
  WHERE json_extract(j.value,'$[0]') > issues.resolved_at
    AND NOT (json_extract(j.value,'$[1]') IS NOT NULL AND json_extract(j.value,'$[1]') = issues.last_release)))`;

/** The project still has stored bytes left today: sample refreshes stop with the event rows. ?2 = project, ?19 = day row key, ?20 = cap. */
const SAMPLE_BUDGET_LEFT = `COALESCE((SELECT stored_bytes FROM rate_limits WHERE project_id = ?2 AND minute = ?19), 0) < ?20`;

/** One upsert per fingerprint (in order of first appearance); counts every accepted event, stored or not. */
export function issueUpsertStmts(db: D1Database, projectId: string, events: IssueEvent[], nowIso: string): D1PreparedStatement[] {
  const groups = new Map<string, IssueEvent[]>();
  for (const e of events) {
    const g = groups.get(e.fingerprint);
    if (g) g.push(e);
    else groups.set(e.fingerprint, [e]);
  }
  return [...groups.entries()].map(([fp, g]) => {
    const first = g[0]!;
    const byTime = [...g].sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : 0)); // stable
    const oldest = byTime[0]!;
    const latest = byTime[byTime.length - 1]!;
    const withRelease = byTime.filter((e) => e.release !== null);
    const overflow = first.overflow ? OVERFLOW[first.overflow] : null; // a group is one fingerprint, so all or none of its events overflowed
    const title = overflow ? overflow.title : [...normalizeMessage(latest.message)].slice(0, MAX_ISSUE_TITLE_CHARS).join("");
    return db
      .prepare(
        `INSERT INTO issues (id, project_id, fingerprint, environment, service, component, type, title, severity_rank, source,
           first_seen, last_seen, first_release, last_release, event_count, sample, created_at, updated_at, last_transition)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, substr(?8, 1, ${MAX_ISSUE_TITLE_CHARS}), ?9, ?10, ?11, ?12, ?13, ?14, ?15, CASE WHEN ${SAMPLE_BUDGET_LEFT} THEN ?16 ELSE NULL END, ?17, ?17, 'new')
         ON CONFLICT (project_id, fingerprint) DO UPDATE SET
           last_transition = CASE
             WHEN status = 'resolved' AND ${REGRESSES} THEN 'regressed'
             WHEN ${ESCALATES} THEN 'escalated'
             ELSE NULL END,
           escalated_at = CASE WHEN ${ESCALATES} THEN ?17 ELSE escalated_at END,
           severity_rank = MAX(severity_rank, excluded.severity_rank),
           title = substr(excluded.title, 1, ${MAX_ISSUE_TITLE_CHARS}),
           first_release = CASE WHEN excluded.first_seen < first_seen THEN COALESCE(excluded.first_release, first_release)
                                ELSE COALESCE(first_release, excluded.first_release) END,
           last_release = CASE WHEN excluded.last_seen >= last_seen AND NOT (status = 'resolved' AND resolved_at IS NOT NULL AND excluded.last_seen <= resolved_at) THEN COALESCE(excluded.last_release, last_release) ELSE last_release END,
           sample = CASE WHEN excluded.last_seen >= last_seen AND ${SAMPLE_BUDGET_LEFT} THEN excluded.sample ELSE sample END,
           first_seen = MIN(first_seen, excluded.first_seen),
           last_seen = MAX(last_seen, excluded.last_seen),
           event_count = event_count + excluded.event_count,
           status = CASE
             WHEN status = 'resolved' AND ${REGRESSES} THEN 'open'
             WHEN status = 'ignored' AND ignored_until IS NOT NULL AND ignored_until <= ?17 THEN 'open'
             ELSE status END,
           regressed_at = CASE WHEN status = 'resolved' AND ${REGRESSES} THEN ?17 ELSE regressed_at END,
           regression_count = regression_count + CASE WHEN status = 'resolved' AND ${REGRESSES} THEN 1 ELSE 0 END,
           updated_at = ?17
         RETURNING id, last_transition, event_count, first_seen, last_seen, last_release, severity_rank, source, title,
           fingerprint, environment, service, component`,
      )
      .bind(
        newId("iss"),
        projectId,
        fp,
        first.environment,
        overflow ? RESERVED_SERVICE : first.service,
        overflow ? overflow.component : first.component,
        first.type,
        title,
        Math.max(...g.map((e) => severityRank(e.severity))),
        first.browser ? "browser" : "server",
        oldest.occurredAt,
        latest.occurredAt,
        withRelease[0]?.release ?? null,
        withRelease[withRelease.length - 1]?.release ?? null,
        g.length,
        buildSample(latest),
        nowIso,
        JSON.stringify(g.map((e) => [e.occurredAt, e.release])),
        dayRowKey(new Date(nowIso)),
        STORED_BYTES_PER_PROJECT_PER_DAY,
      );
  });
}

/** What an issue upsert returns (the RETURNING columns). */
export interface IssueUpsertRow {
  id: string;
  last_transition: "new" | "regressed" | "escalated" | null;
  event_count: number;
  first_seen: string;
  last_seen: string;
  last_release: string | null;
  severity_rank: number;
  source: "server" | "browser";
  title: string;
  fingerprint: string;
  environment: string | null;
  service: string;
  component: string;
}

export function issueTouchFromRow(projectId: string, r: IssueUpsertRow): IssueTouch {
  return {
    issueId: r.id,
    projectId,
    isNew: r.last_transition === "new",
    isRegressed: r.last_transition === "regressed",
    isEscalated: r.last_transition === "escalated",
    fingerprint: r.fingerprint,
    environment: r.environment,
    service: r.service,
    component: r.component,
    severity: severityFromRank(r.severity_rank),
    source: r.source,
    title: r.title,
    eventCount: r.event_count,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    release: r.last_release,
  };
}
