import { env, exports } from "cloudflare:workers";

export const AGENT_TOKEN = "test-agent-token-0123456789abcdef0123";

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
  return exports.default.fetch(new Request(`http://vigia.test${path}`, { method: init.method ?? "GET", headers, body }));
}

const TABLES_CHILDREN_FIRST = ["rate_limits", "event_counters", "events", "components", "ingest_tokens", "projects"];

/** Storage is not reset between tests; call from beforeEach. */
export async function resetDb(): Promise<void> {
  await env.DB.batch(TABLES_CHILDREN_FIRST.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}
