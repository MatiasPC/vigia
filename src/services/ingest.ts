import {
  CLOCK_FUTURE_TOLERANCE_MS,
  CLOCK_PAST_WINDOW_MS,
  DAILY_EVENT_BUDGET,
  MAX_BATCH_EVENTS,
  MAX_ENVIRONMENT_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_REF_CHARS,
  MAX_RELEASE_CHARS,
  MAX_STACK_CHARS,
  MAX_STORED_PER_FINGERPRINT_HOUR,
  RATE_LIMIT_PER_MINUTE,
} from "../config";
import type { ProjectRow } from "../env";
import { ApiError, clip, fromZod } from "../http/errors";
import { fingerprint } from "../lib/fingerprint";
import { nameReads } from "../lib/names";
import { cleanMetadata, cutAndRedact } from "../lib/redact";
import { severityRank, type Severity } from "../lib/severity";
import { hourBucket } from "../lib/time";
import { newId, shortRef } from "../lib/tokens";
import { EventIn, type EventInput } from "../schemas";
import { ensureComponentStmts } from "./components";
import { consumeRateLimit, type RateLimitDecision } from "./ratelimit";
import { fitRedactionBudget } from "./redaction-budget";

export interface IngestResult {
  accepted: number;
  stored: number;
  ids: (string | null)[];
  refs: string[];
}

interface Prepared {
  id: string;
  ref: string;
  service: string;
  component: string;
  type: "error" | "log";
  severity: Severity;
  message: string;
  stack: string | null;
  environment: string | null;
  release: string | null;
  metadata: string;
  occurredAt: string;
  fingerprint: string;
  hour: string;
}

/** Validates the body; `namesRead` is what name normalization handed the redactor (counted in its budget). */
function validate(project: ProjectRow, body: unknown): { events: EventInput[]; isBatch: boolean; namesRead: number } {
  const isBatch = Array.isArray(body);
  const list: unknown[] = isBatch ? body : [body];
  if (list.length === 0) {
    throw new ApiError(422, "empty_batch", "The batch is empty. Send one event or an array of 1 to 50 events.");
  }
  if (list.length > MAX_BATCH_EVENTS) {
    throw new ApiError(422, "batch_too_large", `A batch holds at most ${MAX_BATCH_EVENTS} events, got ${list.length}.`, {
      hint: `Split it into batches of ${MAX_BATCH_EVENTS} or fewer.`,
    });
  }
  let namesRead = 0;
  const events = list.map((item, i) => {
    if (item !== null && typeof item === "object") {
      const raw = item as { service?: unknown; component?: unknown };
      namesRead += nameReads(raw.service) + nameReads(raw.component);
    }
    const parsed = EventIn.safeParse(item);
    if (!parsed.success) throw fromZod(parsed.error, isBatch ? `[${i}]` : "");
    if (parsed.data.project !== undefined && parsed.data.project !== project.slug) {
      throw new ApiError(403, "project_mismatch", `This ingest token belongs to project '${project.slug}', not '${clip(parsed.data.project)}'.`, {
        field: isBatch ? `[${i}].project` : "project",
        hint: "Omit 'project' or send the slug the token was issued for.",
      });
    }
    return parsed.data;
  });
  return { events, isBatch, namesRead };
}

function clampOccurredAt(value: string | undefined, now: Date): string {
  if (value === undefined) return now.toISOString();
  const t = Date.parse(value);
  if (Number.isNaN(t) || t > now.getTime() + CLOCK_FUTURE_TOLERANCE_MS || t < now.getTime() - CLOCK_PAST_WINDOW_MS) {
    return now.toISOString();
  }
  return new Date(t).toISOString();
}

// The reporter's ref rule; a caller-supplied ref is honoured only when it fits it (after the cut).
const REF_RE = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_REF_CHARS}}$`);

function pickRef(supplied: string | undefined): string {
  const ref = supplied?.slice(0, MAX_REF_CHARS);
  return ref !== undefined && REF_RE.test(ref) ? ref : shortRef();
}

/** The stored free text of one event, cut and redacted. The only place ingest hands event text to the redactor. */
export function redactEvent(e: EventInput): Pick<Prepared, "message" | "stack" | "environment" | "release" | "metadata"> {
  return {
    message: cutAndRedact(e.message, MAX_MESSAGE_CHARS),
    stack: e.stack === undefined ? null : cutAndRedact(e.stack, MAX_STACK_CHARS),
    environment: e.environment === undefined ? null : cutAndRedact(e.environment, MAX_ENVIRONMENT_CHARS),
    // A release is an identifier (usually a commit sha, which often holds 7+ digits in a row): emails are
    // masked, digits are kept, like identifier-like metadata keys.
    release: e.release === undefined ? null : cutAndRedact(e.release, MAX_RELEASE_CHARS, true),
    metadata: JSON.stringify(cleanMetadata(e.metadata)),
  };
}

async function prepare(project: ProjectRow, e: EventInput, now: Date): Promise<Prepared> {
  const text = redactEvent(e);
  const occurredAt = clampOccurredAt(e.occurred_at, now);
  return {
    id: newId("evt"),
    ref: pickRef(e.ref),
    service: e.service,
    component: e.component,
    type: e.type,
    severity: e.severity ?? (e.type === "error" ? "error" : "info"),
    ...text,
    occurredAt,
    fingerprint: await fingerprint({
      projectId: project.id,
      environment: text.environment,
      service: e.service,
      component: e.component,
      type: e.type,
      message: text.message,
    }),
    hour: hourBucket(occurredAt),
  };
}

const BUDGET_ALERT_MESSAGE = `Daily ingest budget of ${DAILY_EVENT_BUDGET} events exceeded; events are rejected until 00:00 UTC`;

function refusalError(limit: Extract<RateLimitDecision, { ok: false }>): ApiError {
  const retry = limit.retryAfterSeconds;
  const extra = { retry_after_seconds: retry };
  const headers = { "retry-after": String(retry) };
  if (limit.limit === "day") {
    return new ApiError(
      429,
      "daily_budget_exceeded",
      `This project has used its daily budget of ${DAILY_EVENT_BUDGET} events; events are rejected until 00:00 UTC. Retry in ${retry}s.`,
      { ...extra, hint: "Report only unexpected errors (see the expected-vs-unexpected rule in /integrate.md); the budget resets at 00:00 UTC." },
      headers,
    );
  }
  return new ApiError(
    429,
    "rate_limited",
    `Too many events: this project is limited to ${RATE_LIMIT_PER_MINUTE} per minute. Retry in ${retry}s.`,
    { ...extra, hint: "Wait Retry-After seconds before sending again; the limit counts events, not requests." },
    headers,
  );
}

/** The project's one critical event of the day saying its budget ran out, so the refusals do not go unnoticed. */
async function storeBudgetAlert(db: D1Database, project: ProjectRow, now: Date): Promise<void> {
  const alert = EventIn.parse({ service: "vigia", component: "ingest-budget", type: "log", severity: "critical", message: BUDGET_ALERT_MESSAGE });
  try {
    await storeEvents(db, project, [alert], now);
  } catch (err) {
    console.error("budget_alert_failed", err); // the 429 still goes out
  }
}

export async function ingestEvents(
  db: D1Database,
  project: ProjectRow,
  _tokenId: string,
  body: unknown,
  now: Date = new Date(),
): Promise<IngestResult> {
  const { events, namesRead } = validate(project, body);
  const limit = await consumeRateLimit(db, project.id, events.length, now);
  if (!limit.ok) {
    if (limit.firstOverBudget) await storeBudgetAlert(db, project, now);
    throw refusalError(limit);
  }
  return storeEvents(db, project, fitRedactionBudget(events, namesRead), now);
}

/** Stores already-validated, budget-fitted events (counters, sampled rows, catalog) in one atomic batch. Not rate limited. */
async function storeEvents(db: D1Database, project: ProjectRow, events: EventInput[], now: Date): Promise<IngestResult> {
  const nowIso = now.toISOString();
  const prepared = await Promise.all(events.map((e) => prepare(project, e, now)));

  const groups = new Map<string, Prepared[]>();
  for (const p of prepared) {
    const key = `${p.fingerprint}|${p.hour}`;
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
  }
  const groupList = [...groups.values()];

  // One atomic batch: counter upserts first, then each event is inserted only if its position in the
  // group still fits under the per-fingerprint-hour sample cap (decided from the counter row in the same transaction).
  const counterStmts = groupList.map((g) => {
    const first = g[0]!;
    const last = g[g.length - 1]!;
    const times = g.map((p) => p.occurredAt).sort();
    return db
      .prepare(
        `INSERT INTO event_counters
           (fingerprint, hour, project_id, environment, service, component, type, message, severity_rank, count, first_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint, hour) DO UPDATE SET
           count = count + excluded.count,
           severity_rank = MAX(severity_rank, excluded.severity_rank),
           message = excluded.message,
           first_at = MIN(first_at, excluded.first_at),
           last_at = MAX(last_at, excluded.last_at)`,
      )
      .bind(
        first.fingerprint,
        first.hour,
        project.id,
        first.environment,
        first.service,
        first.component,
        first.type,
        last.message,
        Math.max(...g.map((p) => severityRank(p.severity))),
        g.length,
        times[0]!,
        times[times.length - 1]!,
      );
  });

  const position = new Map<Prepared, { size: number; index: number }>();
  for (const g of groupList) g.forEach((p, index) => position.set(p, { size: g.length, index }));
  const insertStmts = prepared.map((p) => {
    const { size, index } = position.get(p)!;
    return db
      .prepare(
        `INSERT INTO events
           (id, project_id, service, component, type, severity, message, stack, ref, fingerprint, environment, release, metadata, occurred_at, received_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT count FROM event_counters WHERE fingerprint = ? AND hour = ?) <= ?
         RETURNING id`,
      )
      .bind(
        p.id, project.id, p.service, p.component, p.type, p.severity, p.message, p.stack, p.ref, p.fingerprint,
        p.environment, p.release, p.metadata, p.occurredAt, nowIso,
        p.fingerprint, p.hour, MAX_STORED_PER_FINGERPRINT_HOUR - 1 + size - index,
      );
  });

  const pairs = [...new Map(prepared.map((p) => [`${p.service}\u0000${p.component}`, { service: p.service, component: p.component }])).values()];
  const results = await db.batch<{ id: string }>([...counterStmts, ...insertStmts, ...ensureComponentStmts(db, project.id, pairs, nowIso)]);

  const ids = prepared.map((p, i) => {
    const res = results[counterStmts.length + i];
    if (!res) throw new Error("ingest batch returned fewer results than statements");
    return res.results[0]?.id ?? null;
  });

  return {
    accepted: prepared.length,
    stored: ids.filter((id) => id !== null).length,
    ids,
    refs: prepared.map((p) => p.ref),
  };
}
