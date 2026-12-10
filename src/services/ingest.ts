import {
  BROWSER_DAILY_BUDGET,
  BROWSER_MAX_MESSAGE_CHARS,
  BROWSER_RATE_LIMIT_PER_MINUTE,
  CLOCK_FUTURE_TOLERANCE_MS,
  CLOCK_PAST_WINDOW_MS,
  DAILY_EVENT_BUDGET,
  HUB_DAILY_EVENTS_DEFAULT,
  MAX_BATCH_EVENTS,
  MAX_ENVIRONMENT_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_REF_CHARS,
  MAX_RELEASE_CHARS,
  MAX_STACK_CHARS,
  MAX_STORED_PER_FINGERPRINT_HOUR,
  RATE_LIMIT_PER_MINUTE,
  REDACT_LOOKAHEAD_CHARS,
  RESERVED_SERVICE,
  STORED_BYTES_PER_PROJECT_PER_DAY,
} from "../config";
import type { ProjectRow } from "../env";
import { ApiError, clip, fromZod, logError } from "../http/errors";
import { fingerprint } from "../lib/fingerprint";
import { stripInvisible, stripInvisibleKeepLines } from "../lib/invisible";
import { nameReads } from "../lib/names";
import { cleanMetadata, cutAndRedact } from "../lib/redact";
import { severityRank, type Severity } from "../lib/severity";
import { hourBucket } from "../lib/time";
import { newId, shortRef } from "../lib/tokens";
import { EventIn, type EventInput } from "../schemas";
import type { PendingAlert } from "./alerts";
import { BROWSER_ORIGIN, isBrowserEvent, reduceBrowserEvent } from "./browser-events";
import { ensureComponentStmts } from "./components";
import { admitNewIssuesPastLimit } from "./hub-exceptions";
import { capNewIssues } from "./issue-cap";
import { issueTouchFromRow, issueUpsertStmts, type IssueUpsertRow } from "./issue-upsert";
import { consumeRateLimit, dayRowKey, type LimitKind, type RateLimitDecision } from "./ratelimit";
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
  browser: boolean;
  overflow: false | "browser" | "server";
}

/** The hub's own service name (budget alerts, test events); an event from an app that claims it is renamed. */
export { RESERVED_SERVICE };
const RENAMED_SERVICE = "client-vigia";

/**
 * Validates the body; `namesRead` is what name normalization handed the redactor (counted in its budget).
 * Unless `hub` (an event the hub writes itself), the reserved service name is renamed, so apps cannot pose as the hub.
 */
function validate(project: ProjectRow, body: unknown, hub: boolean): { events: EventInput[]; isBatch: boolean; namesRead: number } {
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
    return !hub && parsed.data.service === RESERVED_SERVICE ? { ...parsed.data, service: RENAMED_SERVICE } : parsed.data;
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

/**
 * Strips invisible characters (lib/invisible.ts) from the part of `text` that cutAndRedact(text, max) reads, then
 * cuts and redacts it. Stripping first means a hidden character cannot split an email or a digit run past the masks,
 * and the strip pass reads no more than the redactor does (so the redaction budget bounds it too).
 */
function cleanCut(text: string, max: number, strip: (t: string) => string, keepDigits = false): string {
  return cutAndRedact(strip(text.slice(0, max + REDACT_LOOKAHEAD_CHARS)), max, keepDigits);
}

/**
 * cleanMetadata's flat record with invisible characters stripped from its keys and string values. A browser-relayed
 * event keeps its origin even if the redaction budget trimmed it, so its `source` is never misreported.
 */
function storedMetadata(meta: Record<string, unknown> | undefined, browser: boolean): string {
  const entries: [string, unknown][] = Object.entries(cleanMetadata(meta)).map(([k, v]) => [stripInvisible(k), typeof v === "string" ? stripInvisible(v) : v]);
  if (browser) entries.unshift(["origin", BROWSER_ORIGIN]);
  return JSON.stringify(Object.fromEntries(entries)); // own data properties, even for a "__proto__" key
}

type EventText = Pick<Prepared, "message" | "stack" | "environment" | "release" | "metadata">;

/**
 * The stored free text of one event: invisible characters stripped, cut and redacted. The only place ingest hands
 * event text to the redactor. Service and component are normalized to [a-z0-9._:/-] and refs to [A-Za-z0-9_-]
 * during validation, so no invisible character survives in them either. A browser-relayed event (classified before
 * the redaction budget, see ingestEvents) keeps a one-line message of at most BROWSER_MAX_MESSAGE_CHARS and no stack,
 * unless `keepBrowserStack` (a browser-key event, whose only stack is the one the hub built from validated frames).
 */
function eventText(e: EventInput, browser: boolean, keepBrowserStack = false): EventText {
  return {
    message: cleanCut(e.message, browser ? BROWSER_MAX_MESSAGE_CHARS : MAX_MESSAGE_CHARS, stripInvisible),
    stack: e.stack === undefined || (browser && !keepBrowserStack) ? null : cleanCut(e.stack, MAX_STACK_CHARS, stripInvisibleKeepLines),
    environment: e.environment === undefined ? null : cleanCut(e.environment, MAX_ENVIRONMENT_CHARS, stripInvisible),
    // A release is an identifier (usually a commit sha, which often holds 7+ digits in a row): emails are
    // masked, digits are kept, like identifier-like metadata keys.
    release: e.release === undefined ? null : cleanCut(e.release, MAX_RELEASE_CHARS, stripInvisible, true),
    metadata: storedMetadata(e.metadata, browser),
  };
}

/** eventText of one event as received (browser-relayed or not by its own metadata). */
export function redactEvent(e: EventInput): EventText {
  return eventText(e, isBrowserEvent(e));
}

/** The fingerprint of an event from its stored text: the only place its inputs are chosen. */
function eventFingerprint(projectId: string, e: EventInput, text: EventText): Promise<string> {
  return fingerprint({
    projectId,
    environment: text.environment,
    service: e.service,
    component: e.component,
    type: e.type,
    message: text.message,
  });
}

/**
 * The fingerprint storeHubEvents gives `e` (a server-side event, parsed with EventIn), so a caller can find its issue
 * again (the monitor pass resolves the issue its down event opened).
 */
export function hubEventFingerprint(projectId: string, e: EventInput): Promise<string> {
  return eventFingerprint(projectId, e, eventText(e, false));
}

async function prepare(project: ProjectRow, e: EventInput, browser: boolean, now: Date, keepBrowserStack = false): Promise<Prepared> {
  const text = eventText(e, browser, keepBrowserStack);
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
    fingerprint: await eventFingerprint(project.id, e, text),
    hour: hourBucket(occurredAt),
    browser,
    overflow: false,
  };
}

/** The once-a-day alerts, one per day budget: the project's and the browser-relayed events'. */
const BUDGET_ALERTS: Record<Extract<LimitKind, "day" | "browser_day">, { component: string; message: string }> = {
  day: {
    component: "ingest-budget",
    message: `Daily ingest budget of ${DAILY_EVENT_BUDGET} events exceeded; events are rejected until 00:00 UTC`,
  },
  browser_day: {
    component: "browser-budget",
    message: `Daily budget of ${BROWSER_DAILY_BUDGET} browser-relayed events exceeded; events with metadata.origin "${BROWSER_ORIGIN}" are rejected until 00:00 UTC`,
  },
};

const REFUSALS: Record<LimitKind, { code: string; message: (retry: number, hubBudget: number) => string; hint: string }> = {
  hub_day: {
    code: "hub_budget_exceeded",
    message: (retry, hubBudget) =>
      `The hub has used its daily budget of ${hubBudget} events, shared by all its projects; events are rejected until 00:00 UTC. Retry in ${retry}s.`,
    hint: "The budget is the hub's, not this project's: every project of this hub is refused until it resets at 00:00 UTC. Send nothing before Retry-After passes.",
  },
  day: {
    code: "daily_budget_exceeded",
    message: (retry) => `This project has used its daily budget of ${DAILY_EVENT_BUDGET} events; events are rejected until 00:00 UTC. Retry in ${retry}s.`,
    hint: "Report only unexpected errors (see the expected-vs-unexpected rule in /integrate.md); the budget resets at 00:00 UTC.",
  },
  minute: {
    code: "rate_limited",
    message: (retry) => `Too many events: this project is limited to ${RATE_LIMIT_PER_MINUTE} per minute. Retry in ${retry}s.`,
    hint: "Wait Retry-After seconds before sending again; the limit counts events, not requests.",
  },
  browser_day: {
    code: "browser_daily_budget_exceeded",
    message: (retry) =>
      `This project has used its daily budget of ${BROWSER_DAILY_BUDGET} browser-relayed events (metadata.origin "${BROWSER_ORIGIN}"); they are rejected until 00:00 UTC. Retry in ${retry}s.`,
    hint: "Only browser-relayed events are refused; server-side events are still accepted. The browser budget resets at 00:00 UTC.",
  },
  browser_minute: {
    code: "browser_rate_limited",
    message: (retry) =>
      `Too many browser-relayed events (metadata.origin "${BROWSER_ORIGIN}"): this project accepts ${BROWSER_RATE_LIMIT_PER_MINUTE} per minute. Retry in ${retry}s.`,
    hint: "Wait Retry-After seconds before relaying more browser events; server-side events are still accepted.",
  },
};

function refusalError(limit: Extract<RateLimitDecision, { ok: false }>, hubBudget: number): ApiError {
  const retry = limit.retryAfterSeconds;
  const r = REFUSALS[limit.limit];
  return new ApiError(429, r.code, r.message(retry, hubBudget), { retry_after_seconds: retry, hint: r.hint }, { "retry-after": String(retry) });
}

/**
 * The one critical event of the day saying a day budget ran out, so the refusals do not go unnoticed. It is stored even
 * when the project's stored-bytes budget is spent (at most two such rows a day per project). Its issue touch goes to
 * `onAlerts` marked new: the alert is raised once a day by construction, while its issue is new only the first time.
 */
async function storeBudgetAlert(
  db: D1Database,
  project: ProjectRow,
  now: Date,
  kind: "day" | "browser_day",
  onAlerts?: (alerts: PendingAlert[]) => void,
): Promise<void> {
  const { component, message } = BUDGET_ALERTS[kind];
  const alert = EventIn.parse({ service: RESERVED_SERVICE, component, type: "log", severity: "critical", message });
  const asNew =
    onAlerts && ((alerts: PendingAlert[]) => onAlerts(alerts.map((a) => (a.kind === "issue" ? { ...a, touch: { ...a.touch, isNew: true } } : a))));
  try {
    await storeEvents(db, project, [alert], now, { pastStorageCap: true, hubWritten: true, onAlerts: asNew });
  } catch (err) {
    console.error("budget_alert_failed", err); // the 429 still goes out
  }
}

export interface IngestOptions {
  /** An event the hub writes itself (it may use the reserved service name). */
  hub?: boolean;
  /** The hub's daily event budget, all projects together (the route passes hubDailyEvents(env)). */
  hubBudget?: number;
  /**
   * Receives the alerts this request raised, before it returns or throws: issue touches of accepted events, of new
   * server errors opened past a limit and of the project's budget alert, and the hub budget running out.
   */
  onAlerts?: (alerts: PendingAlert[]) => void;
  /** False for the test event: a refusal then never claims a once-a-day over marker (default true). */
  claimOver?: boolean;
  /**
   * Set only by POST /api/v1/browser-events (a public browser key): its browser events keep `stack`, the hub-built
   * stack of validated frames ("" for none), and the metadata keys `kind` and `via`. Events relayed through
   * /api/v1/events never set it, so they still store no stack (services/browser-events.ts reduceBrowserEvent).
   */
  browserKey?: { stack: string };
}

export async function ingestEvents(
  db: D1Database,
  project: ProjectRow,
  _tokenId: string,
  body: unknown,
  now: Date = new Date(),
  { hub = false, hubBudget = HUB_DAILY_EVENTS_DEFAULT, onAlerts, claimOver = true, browserKey }: IngestOptions = {},
): Promise<IngestResult> {
  const { events: received, namesRead } = validate(project, body, hub);
  // Classified as received, before anything is cut, and reduced before the redaction budget is shared out.
  const browser = received.map(isBrowserEvent);
  const events = received.map((e, i) => (browser[i] ? reduceBrowserEvent(e, browserKey) : e));
  const limit = await consumeRateLimit(db, project.id, events.length, now, browser.filter(Boolean).length, hubBudget, claimOver);
  if (!limit.ok) {
    if (limit.firstOverBudget && (limit.limit === "day" || limit.limit === "browser_day")) await storeBudgetAlert(db, project, now, limit.limit, onAlerts);
    // The hub's budget is no project's: its alert is handed to the caller (no event row: the hub is out of budget).
    if (limit.firstOverBudget && limit.limit === "hub_day") {
      onAlerts?.([{ kind: "hub_budget", day: now.toISOString().slice(0, 10), budget: hubBudget }]);
    }
    // A new server error still opens its issue past a project or hub limit (not past the browser limits).
    // Refusals are the storm case: events that cannot qualify (browser, below error) cost no redaction or hashing.
    const mayQualify = events.some((e, i) => !browser[i] && severityRank(e.severity ?? (e.type === "error" ? "error" : "info")) >= severityRank("error"));
    if (mayQualify && (limit.limit === "day" || limit.limit === "minute" || limit.limit === "hub_day")) {
      try {
        const prepared = await Promise.all(fitRedactionBudget(events, namesRead).map((e, i) => prepare(project, e, browser[i]!, now)));
        const touches = await admitNewIssuesPastLimit(db, project, prepared, now);
        if (touches.length > 0) onAlerts?.(touches.map((touch) => ({ kind: "issue" as const, touch })));
      } catch (err) {
        logError("exception_issue_failed", err); // the 429 still goes out
      }
    }
    throw refusalError(limit, hubBudget);
  }
  return storeEvents(db, project, fitRedactionBudget(events, namesRead), now, { browser, onAlerts, hubWritten: hub, keepBrowserStack: browserKey !== undefined });
}

/** What storeHubEvents returns: the ingest result plus the id of each event's issue (one per fingerprint, in order). */
export interface HubStoreResult extends IngestResult {
  issueIds: string[];
}

/**
 * Stores events the hub writes itself (the monitor pass's uptime events): no rate limit, past the stored-bytes cap,
 * exempt from the new-issue cap, and no alerts (their issue touches are never handed to the notifier: monitors alert
 * as monitor.*). The upsert opens the issue, or reopens a resolved one as a regression.
 */
export async function storeHubEvents(db: D1Database, project: ProjectRow, events: EventInput[], now: Date): Promise<HubStoreResult> {
  let issueIds: string[] = [];
  const result = await storeEvents(db, project, events, now, { pastStorageCap: true, hubWritten: true, onIssueIds: (ids) => (issueIds = ids) });
  return { ...result, issueIds };
}

/** The UTF-8 bytes of one stored events row: every column, all text. */
const EVENT_ROW_BYTES = `length(CAST(id || project_id || service || component || type || severity || message || IFNULL(stack, '') || ref
  || fingerprint || IFNULL(environment, '') || IFNULL(release, '') || metadata || occurred_at || received_at AS BLOB))`;

/**
 * Stores already-validated, budget-fitted events (counters, sampled rows, catalog) in one atomic batch. Not rate
 * limited. `browser[i]` says whether events[i] is browser-relayed (absent: not). `pastStorageCap` (events the hub writes
 * itself: budget alerts, monitor outages) stores rows even when the day's stored-bytes budget is spent; their bytes are still added.
 * `hubWritten` (events the hub writes itself) exempts them from the new-issue cap. `onIssueIds` receives the id of
 * each fingerprint's issue, in order of first appearance. `keepBrowserStack` (browser-key events only) stores the
 * browser events' hub-built stacks instead of dropping them.
 */
async function storeEvents(
  db: D1Database,
  project: ProjectRow,
  events: EventInput[],
  now: Date,
  {
    browser = [],
    pastStorageCap = false,
    hubWritten = false,
    onAlerts,
    onIssueIds,
    keepBrowserStack = false,
  }: {
    browser?: boolean[];
    pastStorageCap?: boolean;
    hubWritten?: boolean;
    onAlerts?: (alerts: PendingAlert[]) => void;
    onIssueIds?: (ids: string[]) => void;
    keepBrowserStack?: boolean;
  } = {},
): Promise<IngestResult> {
  const nowIso = now.toISOString();
  const dayKey = dayRowKey(now);
  const prepared = await Promise.all(events.map((e, i) => prepare(project, e, browser[i] ?? false, now, keepBrowserStack)));
  if (!hubWritten) await capNewIssues(db, project.id, prepared, now); // the hub's own events never overflow

  const groups = new Map<string, Prepared[]>();
  for (const p of prepared) {
    const key = `${p.fingerprint}|${p.hour}`;
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
  }
  const groupList = [...groups.values()];

  // One atomic batch: counter upserts first, then each event is inserted only if its position in the
  // group still fits under the per-fingerprint-hour sample cap (decided from the counter row in the same transaction)
  // and the project's stored bytes for the UTC day are under STORED_BYTES_PER_PROJECT_PER_DAY; then the bytes of the
  // rows just stored are added to the day row. The cap is checked per batch, so a day overshoots it by at most one
  // request's rows (bounded by the body cap and the redaction budget).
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
           AND (? OR COALESCE((SELECT stored_bytes FROM rate_limits WHERE project_id = ? AND minute = ?), 0) < ?)
         RETURNING id`,
      )
      .bind(
        p.id, project.id, p.service, p.component, p.type, p.severity, p.message, p.stack, p.ref, p.fingerprint,
        p.environment, p.release, p.metadata, p.occurredAt, nowIso,
        p.fingerprint, p.hour, MAX_STORED_PER_FINGERPRINT_HOUR - 1 + size - index,
        pastStorageCap ? 1 : 0, project.id, dayKey, STORED_BYTES_PER_PROJECT_PER_DAY,
      );
  });
  // Nothing is written when no row was stored (GROUP BY yields no row).
  const storedBytesStmt = db
    .prepare(
      `INSERT INTO rate_limits (project_id, minute, count, stored_bytes)
       SELECT ?1, ?2, 0, SUM(${EVENT_ROW_BYTES}) FROM events WHERE id IN (SELECT value FROM json_each(?3)) GROUP BY project_id
       ON CONFLICT(project_id, minute) DO UPDATE SET stored_bytes = stored_bytes + excluded.stored_bytes`,
    )
    .bind(project.id, dayKey, JSON.stringify(prepared.map((p) => p.id)));

  const pairs = [...new Map(prepared.map((p) => [`${p.service}\u0000${p.component}`, { service: p.service, component: p.component }])).values()];
  const issueStmts = issueUpsertStmts(db, project.id, prepared, nowIso);
  const results = await db.batch<{ id: string } & Partial<IssueUpsertRow>>([
    ...counterStmts,
    ...insertStmts,
    storedBytesStmt,
    ...issueStmts,
    ...ensureComponentStmts(db, project.id, pairs, nowIso),
  ]);

  const ids = prepared.map((p, i) => {
    const res = results[counterStmts.length + i];
    if (!res) throw new Error("ingest batch returned fewer results than statements");
    return res.results[0]?.id ?? null;
  });

  if (onAlerts || onIssueIds) {
    const base = counterStmts.length + insertStmts.length + 1;
    const rows = issueStmts.map((_, j) => {
      const row = results[base + j]?.results[0];
      if (!row) throw new Error("ingest batch returned fewer results than statements");
      return row as IssueUpsertRow;
    });
    onIssueIds?.(rows.map((r) => r.id));
    if (onAlerts && rows.length > 0) onAlerts(rows.map((row) => ({ kind: "issue", touch: issueTouchFromRow(project.id, row) })));
  }

  return {
    accepted: prepared.length,
    stored: ids.filter((id) => id !== null).length,
    ids,
    refs: prepared.map((p) => p.ref),
  };
}
