import { MAX_WEBHOOKS, WEBHOOK_DELIVERIES_KEPT, WEBHOOK_RETRY_DELAY_MS, WEBHOOK_TIMEOUT_MS } from "../config";
import { ApiError, clip } from "../http/errors";
import { generateWebhookSecret, signStandardWebhook } from "../lib/standard-webhooks";
import { newId } from "../lib/tokens";
import { SUBSCRIBABLE_ALERT_TYPES } from "../schemas";
import { requireProjectRow } from "./projects";

export type AlertType = "issue.new" | "issue.spike" | "monitor.down" | "monitor.up" | "hub.budget" | "test" | "digest" | "notice";
export type SubscribableType = (typeof SUBSCRIBABLE_ALERT_TYPES)[number];
export type DeliveryStatus = "delivered" | "failed" | "skipped";

/** Outgoing fetches still allowed in this run; each fetch subtracts 1. Shared and mutated by the caller's notifier. */
export interface FetchBudget {
  remaining: number;
}

export interface WebhookRow {
  id: string;
  url: string;
  secret: string;
  /** JSON array of subscribed types. */
  events: string;
  project_id: string | null;
  created_at: string;
  disabled_at: string | null;
}

export interface DeliveryResult {
  status: DeliveryStatus;
  http_status: number | null;
  attempts: number;
  error: string | null;
  id: string;
}

export interface DeliveryRow {
  id: string;
  webhook_id: string;
  type: string;
  status: DeliveryStatus;
  http_status: number | null;
  attempts: number;
  error: string | null;
  created_at: string;
}

export interface DeliverOptions {
  fetch: typeof fetch;
  now: Date;
  budget: FetchBudget;
  /** Defaults to WEBHOOK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Defaults to WEBHOOK_RETRY_DELAY_MS. */
  retryDelayMs?: number;
}

/** The types a hook subscribed to (stored JSON), ignoring anything unknown. */
export function hookEvents(hook: Pick<WebhookRow, "events">): SubscribableType[] {
  try {
    const parsed: unknown = JSON.parse(hook.events);
    return Array.isArray(parsed) ? parsed.filter((e): e is SubscribableType => (SUBSCRIBABLE_ALERT_TYPES as readonly string[]).includes(e)) : [];
  } catch {
    return [];
  }
}

/** Whether `hook` receives `type`: subscribed directly; `digest` and `notice` go to anyone subscribed to at least one type they contain (`notice` counts as issue.new). */
export function hookWants(hook: Pick<WebhookRow, "events">, type: AlertType): boolean {
  const events = hookEvents(hook);
  if (type === "digest") return events.length > 0;
  if (type === "notice") return events.includes("issue.new");
  return events.includes(type);
}

// ---- CRUD ----

export interface WebhookView {
  id: string;
  url: string;
  events: SubscribableType[];
  project: string | null;
  created_at: string;
  last_delivery: { type: string; status: DeliveryStatus; http_status: number | null; at: string } | null;
}

function parseHttpsUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError(422, "invalid_url", `'${clip(raw)}' is not a valid URL.`, { field: "url", hint: "Use an https URL, e.g. 'https://hooks.example.com/vigia'." });
  }
  if (u.protocol !== "https:") {
    throw new ApiError(422, "invalid_url", "Webhook URLs must use https.", { field: "url", hint: "Use an https URL, e.g. 'https://hooks.example.com/vigia'." });
  }
  return u.toString();
}

type ListRow = WebhookRow & { project_slug: string | null };

function view(row: ListRow, last: DeliveryRow | undefined): WebhookView {
  return {
    id: row.id,
    url: row.url,
    events: hookEvents(row),
    project: row.project_slug,
    created_at: row.created_at,
    last_delivery: last ? { type: last.type, status: last.status, http_status: last.http_status, at: last.created_at } : null,
  };
}

export async function createWebhook(
  db: D1Database,
  input: { url: string; events?: SubscribableType[]; project?: string },
  now: Date = new Date(),
): Promise<{ webhook: WebhookView; secret: string }> {
  const url = parseHttpsUrl(input.url);
  const projectId = input.project ? (await requireProjectRow(db, input.project)).id : null;
  const active = await db.prepare("SELECT COUNT(*) AS n FROM webhooks WHERE disabled_at IS NULL").first<{ n: number }>();
  if ((active?.n ?? 0) >= MAX_WEBHOOKS) {
    throw new ApiError(409, "webhook_limit", `At most ${MAX_WEBHOOKS} active webhooks.`, { hint: "DELETE /api/v1/webhooks/:id removes one." });
  }
  const id = newId("whk");
  const secret = generateWebhookSecret();
  const events = [...new Set(input.events ?? SUBSCRIBABLE_ALERT_TYPES)];
  const createdAt = now.toISOString();
  await db
    .prepare("INSERT INTO webhooks (id, url, secret, events, project_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, url, secret, JSON.stringify(events), projectId, createdAt)
    .run();
  return { webhook: { id, url, events, project: input.project ?? null, created_at: createdAt, last_delivery: null }, secret };
}

/** Active webhooks, oldest first. For the notifier. */
export async function listActiveWebhookRows(db: D1Database): Promise<WebhookRow[]> {
  const { results } = await db.prepare("SELECT * FROM webhooks WHERE disabled_at IS NULL ORDER BY created_at, id").all<WebhookRow>();
  return results;
}

export async function getWebhookRow(db: D1Database, id: string): Promise<WebhookRow> {
  const row = await db.prepare("SELECT * FROM webhooks WHERE id = ?").bind(id).first<WebhookRow>();
  if (!row) throw new ApiError(404, "webhook_not_found", `No webhook with id '${clip(id)}'.`, { hint: "GET /api/v1/webhooks lists webhook ids" });
  return row;
}

/** Webhooks without their secret, each with its latest delivery. */
export async function listWebhooks(db: D1Database): Promise<WebhookView[]> {
  const [hooks, last] = await Promise.all([
    db
      .prepare("SELECT w.*, p.slug AS project_slug FROM webhooks w LEFT JOIN projects p ON p.id = w.project_id ORDER BY w.created_at, w.id")
      .all<ListRow>(),
    db
      .prepare(
        "SELECT * FROM webhook_deliveries WHERE rowid IN (SELECT MAX(rowid) FROM webhook_deliveries GROUP BY webhook_id)",
      )
      .all<DeliveryRow>(),
  ]);
  const byHook = new Map(last.results.map((d) => [d.webhook_id, d]));
  return hooks.results.map((h) => view(h, byHook.get(h.id)));
}

export async function deleteWebhook(db: D1Database, id: string): Promise<void> {
  await getWebhookRow(db, id);
  await db.batch([
    db.prepare("DELETE FROM webhook_deliveries WHERE webhook_id = ?").bind(id),
    db.prepare("DELETE FROM webhooks WHERE id = ?").bind(id),
  ]);
}

export async function listDeliveries(db: D1Database, id: string, limit = 20): Promise<DeliveryRow[]> {
  await getWebhookRow(db, id);
  const { results } = await db
    .prepare("SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .bind(id, Math.min(Math.max(Math.trunc(limit) || 20, 1), WEBHOOK_DELIVERIES_KEPT))
    .all<DeliveryRow>();
  return results;
}

// ---- delivery ----

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

interface Attempt {
  status: DeliveryStatus;
  http: number | null;
  error: string | null;
  retry: boolean;
}

async function attempt(url: string, init: RequestInit, f: typeof fetch, timeoutMs: number): Promise<Attempt> {
  try {
    const res = await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    // Drain nothing we need; release the connection.
    void res.body?.cancel().catch(() => {});
    if (res.status >= 200 && res.status < 300) return { status: "delivered", http: res.status, error: null, retry: false };
    return { status: "failed", http: res.status, error: `http_${res.status}`, retry: res.status >= 500 };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { status: "failed", http: null, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error", retry: true };
  }
}

/**
 * POSTs one signed alert to `hook` and logs it (one webhook_deliveries row; rows past WEBHOOK_DELIVERIES_KEPT are
 * deleted in the same batch). A network error, timeout or 5xx is retried once after the retry delay when the budget
 * allows; 3xx and 4xx are not. With no budget left before the first fetch the delivery is `skipped`.
 */
export async function deliver(
  db: D1Database,
  hook: WebhookRow,
  type: AlertType,
  payload: object,
  opts: DeliverOptions,
): Promise<DeliveryResult> {
  const msgId = newId("msg");
  const timestamp = Math.floor(opts.now.getTime() / 1000);
  const body = JSON.stringify(payload);
  const init: RequestInit = {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/json",
      "webhook-id": msgId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await signStandardWebhook(hook.secret, msgId, timestamp, body),
    },
    body,
  };
  const timeoutMs = opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS;

  let attempts = 0;
  let last: Attempt = { status: "skipped", http: null, error: "fetch_budget", retry: false };
  while (attempts < 2) {
    if (opts.budget.remaining <= 0) break;
    if (attempts > 0) await sleep(opts.retryDelayMs ?? WEBHOOK_RETRY_DELAY_MS);
    opts.budget.remaining -= 1;
    attempts += 1;
    last = await attempt(hook.url, init, opts.fetch, timeoutMs);
    if (!last.retry) break;
  }

  const result: DeliveryResult = { status: last.status, http_status: last.http, attempts, error: last.error, id: msgId };
  await db.batch(deliveryLogStmts(db, hook.id, { ...result, type, created_at: opts.now.toISOString() }));
  return result;
}

/**
 * The statements that log one delivery: insert its webhook_deliveries row, then delete the webhook's rows past
 * WEBHOOK_DELIVERIES_KEPT. Run them in one batch (deliver(), and the notifier for webhooks it skips).
 */
export function deliveryLogStmts(
  db: D1Database,
  webhookId: string,
  row: { id: string; type: AlertType; status: DeliveryStatus; http_status: number | null; attempts: number; error: string | null; created_at: string },
): D1PreparedStatement[] {
  return [
    db
      .prepare("INSERT INTO webhook_deliveries (id, webhook_id, type, status, http_status, attempts, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(row.id, webhookId, row.type, row.status, row.http_status, row.attempts, row.error, row.created_at),
    db
      .prepare(
        "DELETE FROM webhook_deliveries WHERE webhook_id = ? AND id NOT IN (SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
      )
      .bind(webhookId, webhookId, WEBHOOK_DELIVERIES_KEPT),
  ];
}

/** Sends the `test` alert to one webhook with the global fetch (the REST and MCP test endpoints). */
export function sendTestDelivery(db: D1Database, hook: WebhookRow, now: Date = new Date()): Promise<DeliveryResult> {
  return deliver(db, hook, "test", { type: "test", timestamp: now.toISOString(), message: "Test delivery from Vigía." }, { fetch: (...a) => fetch(...a), now, budget: { remaining: 2 } });
}
