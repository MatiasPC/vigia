import type { ProjectRow } from "../env";
import { ApiError, clip } from "../http/errors";
import { normalizeEventName } from "../lib/names";
import { parseWindow } from "../lib/time";
import type { EventsQueryInput } from "../schemas";
import { eventSource, type EventSource } from "./browser-events";
import { RESERVED_SERVICE, ingestEvents } from "./ingest";
import { requireProjectRow } from "./projects";

const STACK_HEAD_LINES = 10;
const DEFAULT_LIMIT = 50;

export interface EventSummary {
  id: string;
  project: string;
  service: string;
  component: string;
  type: string;
  severity: string;
  message: string;
  ref: string;
  fingerprint: string;
  environment: string | null;
  release: string | null;
  metadata: Record<string, unknown>;
  /** "browser" for a browser-relayed event (metadata.origin "client-error"), else "server". */
  source: EventSource;
  occurred_at: string;
  received_at: string;
  stack_head: string | null;
}
export type EventFull = EventSummary & { stack: string | null };

interface EventRow extends Omit<EventSummary, "metadata" | "source" | "stack_head"> {
  metadata: string;
  stack: string | null;
}

const COLUMNS = `e.id, p.slug AS project, e.service, e.component, e.type, e.severity, e.message, e.ref, e.fingerprint,
  e.environment, e.release, e.metadata, e.occurred_at, e.received_at, e.stack`;

function parseMetadata(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // corrupt value: treat as empty
  }
  return {};
}

function toFull({ stack, metadata, occurred_at, received_at, ...rest }: EventRow): EventFull {
  const meta = parseMetadata(metadata);
  return {
    ...rest,
    metadata: meta,
    source: eventSource(meta),
    occurred_at,
    received_at,
    stack_head: stack === null ? null : stack.split("\n").slice(0, STACK_HEAD_LINES).join("\n"),
    stack,
  };
}

function encodeCursor(occurredAt: string, id: string): string {
  return btoa(`${occurredAt}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { occurredAt: string; id: string } {
  try {
    const raw = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const at = raw.indexOf("|");
    if (at > 0 && at < raw.length - 1) return { occurredAt: raw.slice(0, at), id: raw.slice(at + 1) };
  } catch {
    // fall through
  }
  throw new ApiError(422, "invalid_field", "cursor is not valid. Pass the next_cursor value from the previous page unchanged.", {
    field: "cursor",
    hint: "Example: ?cursor=<next_cursor>",
  });
}

export async function listEvents(
  db: D1Database,
  q: EventsQueryInput,
): Promise<{ events: EventSummary[]; next_cursor: string | null }> {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.project !== undefined) {
    where.push("e.project_id = ?");
    args.push((await requireProjectRow(db, q.project)).id);
  }
  for (const key of ["service", "component", "severity", "type", "environment", "fingerprint", "ref"] as const) {
    const v = q[key];
    if (v !== undefined) {
      where.push(`e.${key} = ?`);
      // Names are stored normalized (render:/leads/[id] -> render:/leads/:id), so filters are normalized the same way.
      args.push(key === "service" || key === "component" ? normalizeEventName(v) : v);
    }
  }
  if (q.since !== undefined || q.until !== undefined) {
    const w = parseWindow(q.since, q.until);
    where.push("e.occurred_at >= ? AND e.occurred_at <= ?");
    args.push(w.since, w.until);
  }
  if (q.cursor !== undefined) {
    const c = decodeCursor(q.cursor);
    where.push("(e.occurred_at, e.id) < (?, ?)");
    args.push(c.occurredAt, c.id);
  }
  const limit = q.limit ?? DEFAULT_LIMIT;
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM events e JOIN projects p ON p.id = e.project_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?`,
    )
    .bind(...args, limit + 1)
    .all<EventRow>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  const events = page.map((r) => {
    const { stack: _stack, ...summary } = toFull(r);
    return summary;
  });
  return { events, next_cursor: results.length > limit && last ? encodeCursor(last.occurred_at, last.id) : null };
}

export async function getEvent(db: D1Database, id: string): Promise<EventFull> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM events e JOIN projects p ON p.id = e.project_id WHERE e.id = ?`)
    .bind(id)
    .first<EventRow>();
  if (!row) {
    throw new ApiError(404, "event_not_found", `No event with id '${clip(id)}'.`, {
      hint: "Ids come from GET /api/v1/events or from the sample_event_id of GET /api/v1/events/groups",
    });
  }
  return toFull(row);
}

/** The newest stored event of a fingerprint (same pick as listGroups' sample), or null once its events are purged. */
export async function latestEventByFingerprint(db: D1Database, fingerprint: string): Promise<EventFull | null> {
  const row = await db
    .prepare(
      `SELECT ${COLUMNS} FROM events e JOIN projects p ON p.id = e.project_id
       WHERE e.fingerprint = ? ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`,
    )
    .bind(fingerprint)
    .first<EventRow>();
  return row ? toFull(row) : null;
}

/** `hubBudget`: the hub's daily event budget (callers pass hubDailyEvents(env); default HUB_DAILY_EVENTS_DEFAULT). */
export async function sendTestEvent(
  db: D1Database,
  project: ProjectRow,
  { hubBudget }: { hubBudget?: number } = {},
): Promise<{ event_id: string; ref: string; fingerprint: string }> {
  const event = { service: RESERVED_SERVICE, component: "connection-test", type: "log", severity: "info", message: "Vigía connection test", environment: "test" };
  // No onAlerts: test events are info and never alert. claimOver false: a refused test event must not use up the
  // day's once-a-day budget alert (hub or project); the next real request claims it and raises it.
  const result = await ingestEvents(db, project, "test-event", event, new Date(), { hub: true, hubBudget, claimOver: false });
  const id = result.ids[0];
  if (!id) {
    throw new ApiError(
      429,
      "test_event_not_stored",
      "The test event was counted but not stored: too many identical test events this hour, or the project used up today's stored-bytes budget.",
      { hint: "Try again in the next hour (the stored-bytes budget resets at 00:00 UTC), or send a real event to POST /api/v1/events" },
    );
  }
  const row = await db.prepare("SELECT fingerprint FROM events WHERE id = ?").bind(id).first<{ fingerprint: string }>();
  return { event_id: id, ref: result.refs[0]!, fingerprint: row!.fingerprint };
}
