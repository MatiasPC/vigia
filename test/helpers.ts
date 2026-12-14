import { env, exports } from "cloudflare:workers";

export const AGENT_TOKEN = "test-agent-token-0123456789abcdef0123";
export const READ_TOKEN = "vgr_test-read-token-0123456789abcdef0123";
export const TRIAGE_TOKEN = "vgt_test-triage-token-0123456789abcdef01";
/** Requests go to this origin; printed URLs must come from PUBLIC_URL instead. */
export const ORIGIN = "https://vigia.test";

export interface ApiInit {
  method?: string;
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
  rawBody?: string;
}

export function api(path: string, init: ApiInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  let body: string | undefined = init.rawBody;
  if (body === undefined && init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers["content-type"] ??= "application/json";
  }
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers, body }));
}

const TABLES_CHILDREN_FIRST = ["browser_keys", "monitor_incidents", "monitors", "webhook_deliveries", "webhooks", "alert_counters", "hub_usage", "issue_triage", "issues", "rate_limits", "event_counters", "events", "components", "ingest_tokens", "projects"];

/** Storage is not reset between tests; call from beforeEach. */
export async function resetDb(): Promise<void> {
  await env.DB.batch(TABLES_CHILDREN_FIRST.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

/**
 * Wraps a D1Database and meters what runs through it: statements executed and the sum of D1's
 * `meta.rows_written` (the quota the free tier counts). `first()` is metered by running `all()`.
 */
export function meteredDb(db: D1Database = env.DB): { db: D1Database; rowsWritten: () => number; statements: () => number } {
  let written = 0;
  let statements = 0;
  const inner = new WeakMap<object, D1PreparedStatement>();
  const add = <R extends { meta: { rows_written?: number } }>(r: R): R => {
    statements++;
    written += r.meta.rows_written ?? 0;
    return r;
  };
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const w = {
      bind: (...values: unknown[]) => wrap(s.bind(...values)),
      run: async () => add(await s.run()),
      all: async () => add(await s.all()),
      first: async (column?: string) => {
        const row = add(await s.all<Record<string, unknown>>()).results[0] ?? null;
        return column === undefined ? row : (row?.[column] ?? null);
      },
      raw: () => {
        throw new Error("meteredDb: raw() is not metered");
      },
    };
    inner.set(w, s);
    return w as unknown as D1PreparedStatement;
  };
  const wrapped = {
    prepare: (query: string) => wrap(db.prepare(query)),
    batch: async (stmts: D1PreparedStatement[]) => (await db.batch(stmts.map((x) => inner.get(x) ?? x))).map(add),
    exec: (query: string) => db.exec(query),
  };
  return { db: wrapped as unknown as D1Database, rowsWritten: () => written, statements: () => statements };
}
