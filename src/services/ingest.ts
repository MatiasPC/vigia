import {
  CLOCK_FUTURE_TOLERANCE_MS,
  CLOCK_PAST_WINDOW_MS,
  MAX_BATCH_EVENTS,
  MAX_MESSAGE_CHARS,
  MAX_STACK_CHARS,
  MAX_STORED_PER_FINGERPRINT_HOUR,
} from "../config";
import type { ProjectRow } from "../env";
import { ApiError, fromZod } from "../http/errors";
import { fingerprint } from "../lib/fingerprint";
import { cleanMetadata, redactText } from "../lib/redact";
import { severityRank, type Severity } from "../lib/severity";
import { hourBucket } from "../lib/time";
import { newId, shortRef } from "../lib/tokens";
import { EventIn, type EventInput } from "../schemas";
import { ensureComponentStmts } from "./components";
import { consumeRateLimit } from "./ratelimit";

const TOUCH_INTERVAL_MS = 3_600_000;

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

function validate(project: ProjectRow, body: unknown): { events: EventInput[]; isBatch: boolean } {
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
  const events = list.map((item, i) => {
    const parsed = EventIn.safeParse(item);
    if (!parsed.success) throw fromZod(parsed.error, isBatch ? `[${i}]` : "");
    if (parsed.data.project !== undefined && parsed.data.project !== project.slug) {
      throw new ApiError(403, "project_mismatch", `This ingest token belongs to project '${project.slug}', not '${parsed.data.project}'.`, {
        field: isBatch ? `[${i}].project` : "project",
        hint: "Omit 'project' or send the slug the token was issued for.",
      });
    }
    return parsed.data;
  });
  return { events, isBatch };
}

/** Cuts to `max` chars before redacting (the email regex is quadratic on long unbroken text), never leaving half a surrogate pair. */
function redactTruncated(text: string, max: number): string {
  const out = redactText(text.slice(0, max)).slice(0, max);
  return /[\ud800-\udbff]$/.test(out) ? out.slice(0, -1) : out;
}

function clampOccurredAt(value: string | undefined, now: Date): string {
  if (value === undefined) return now.toISOString();
  const t = Date.parse(value);
  if (Number.isNaN(t) || t > now.getTime() + CLOCK_FUTURE_TOLERANCE_MS || t < now.getTime() - CLOCK_PAST_WINDOW_MS) {
    return now.toISOString();
  }
  return new Date(t).toISOString();
}

async function prepare(project: ProjectRow, e: EventInput, now: Date): Promise<Prepared> {
  const message = redactTruncated(e.message, MAX_MESSAGE_CHARS);
  const occurredAt = clampOccurredAt(e.occurred_at, now);
  const environment = e.environment ?? null;
  return {
    id: newId("evt"),
    ref: e.ref ?? shortRef(),
    service: e.service,
    component: e.component,
    type: e.type,
    severity: e.severity ?? (e.type === "error" ? "error" : "info"),
    message,
    stack: e.stack === undefined ? null : redactTruncated(e.stack, MAX_STACK_CHARS),
    environment,
    release: e.release ?? null,
    metadata: JSON.stringify(cleanMetadata(e.metadata)),
    occurredAt,
    fingerprint: await fingerprint({ projectId: project.id, environment, service: e.service, component: e.component, type: e.type, message }),
    hour: hourBucket(occurredAt),
  };
}

export async function ingestEvents(
  db: D1Database,
  project: ProjectRow,
  tokenId: string,
  body: unknown,
  now: Date = new Date(),
): Promise<IngestResult> {
  const { events } = validate(project, body);

  const limit = await consumeRateLimit(db, project.id, events.length, now);
  if (!limit.ok) {
    throw new ApiError(
      429,
      "rate_limited",
      `Too many events: this project is limited to 300 per minute. Retry in ${limit.retryAfterSeconds}s.`,
      { retry_after_seconds: limit.retryAfterSeconds, hint: "Batch events and back off on 429." },
      { "retry-after": String(limit.retryAfterSeconds) },
    );
  }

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

  const counterResults = await db.batch<{ count: number }>(
    groupList.map((g) => {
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
             last_at = MAX(last_at, excluded.last_at)
           RETURNING count`,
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
    }),
  );

  const toStore = new Set<Prepared>();
  groupList.forEach((g, i) => {
    const total = counterResults[i]?.results[0]?.count ?? g.length;
    const room = Math.max(0, MAX_STORED_PER_FINGERPRINT_HOUR - (total - g.length));
    g.slice(0, room).forEach((p) => toStore.add(p));
  });

  const stored = prepared.filter((p) => toStore.has(p));
  const pairs = [...new Map(prepared.map((p) => [`${p.service}\u0000${p.component}`, { service: p.service, component: p.component }])).values()];
  const staleBefore = new Date(now.getTime() - TOUCH_INTERVAL_MS).toISOString();
  await db.batch([
    ...stored.map((p) =>
      db
        .prepare(
          `INSERT INTO events
             (id, project_id, service, component, type, severity, message, stack, ref, fingerprint, environment, release, metadata, occurred_at, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(p.id, project.id, p.service, p.component, p.type, p.severity, p.message, p.stack, p.ref, p.fingerprint, p.environment, p.release, p.metadata, p.occurredAt, nowIso),
    ),
    ...ensureComponentStmts(db, project.id, pairs, nowIso),
    db
      .prepare("UPDATE ingest_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
      .bind(nowIso, tokenId, staleBefore),
  ]);

  return {
    accepted: prepared.length,
    stored: stored.length,
    ids: prepared.map((p) => (toStore.has(p) ? p.id : null)),
    refs: prepared.map((p) => p.ref),
  };
}
