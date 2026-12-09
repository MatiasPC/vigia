import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import { BROWSER_DAILY_BUDGET, BROWSER_RATE_LIMIT_PER_MINUTE, DAILY_EVENT_BUDGET, RATE_LIMIT_PER_MINUTE } from "../src/config";
import type { ProjectRow } from "../src/env";
import { ApiError } from "../src/http/errors";
import { ingestEvents } from "../src/services/ingest";
import { consumeRateLimit } from "../src/services/ratelimit";
import { AGENT_TOKEN, api, meteredDb, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const json = async (r: Response) => (await r.json()) as any;
const ingest = (token: string, body: unknown) => api("/api/v1/events", { method: "POST", token, body });
const lastEvent = () => env.DB.prepare("SELECT * FROM events ORDER BY rowid DESC LIMIT 1").first<any>();

const ok = { service: "web", component: "home", type: "error", message: "boom" };
/** What the guide's /api/client-error relay forwards. */
const fromBrowser = (extra: Record<string, unknown> = {}) => ({
  service: "web",
  component: "client-error",
  type: "error",
  message: "TypeError: x is undefined",
  metadata: { path: "/leads/:id", origin: "client-error" },
  ...extra,
});

// Fixed clock: 30 s into a minute, 7 h 50 min 30 s before the next 00:00 UTC (as in ingest.test.ts).
const T = new Date("2026-10-20T16:09:30.000Z");
const SECONDS_TO_MIDNIGHT = 7 * 3600 + 50 * 60 + 30;

/** Today's day row (the fold's running total) with `count` events of which `browser` were browser-relayed. */
const setDay = (projectId: string, count: number, browser: number) =>
  env.DB.prepare(
    `INSERT INTO rate_limits (project_id, minute, count, browser) VALUES (?, 'day:2026-10-20', ?, ?)
     ON CONFLICT(project_id, minute) DO UPDATE SET count = excluded.count, browser = excluded.browser`,
  )
    .bind(projectId, count, browser)
    .run();
const limitRows = async (projectId: string) =>
  (await env.DB.prepare("SELECT minute, count, browser FROM rate_limits WHERE project_id = ? ORDER BY minute").bind(projectId).all()).results;

async function mkProject(slug = "shop"): Promise<{ tok: string; project: ProjectRow }> {
  const tok = (await json(await agent("/api/v1/projects", "POST", { slug, name: slug }))).ingest_token.token;
  const project = (await env.DB.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>())!;
  return { tok, project };
}

async function refusal(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("expected the ingest to be refused");
}

describe("browser budget (rate limiter)", () => {
  beforeEach(resetDb);

  it(`allows ${BROWSER_RATE_LIMIT_PER_MINUTE} browser events a minute, counted inside the project's ${RATE_LIMIT_PER_MINUTE}`, async () => {
    expect(BROWSER_RATE_LIMIT_PER_MINUTE).toBe(20);
    expect(await consumeRateLimit(env.DB, "br-a", BROWSER_RATE_LIMIT_PER_MINUTE, T, BROWSER_RATE_LIMIT_PER_MINUTE)).toEqual({ ok: true });
    expect(await consumeRateLimit(env.DB, "br-a", 1, T, 1)).toEqual({ ok: false, limit: "browser_minute", retryAfterSeconds: 30, firstOverBudget: false });
    // Server events still go through, and the browser ones already used part of the project's minute.
    expect((await consumeRateLimit(env.DB, "br-a", RATE_LIMIT_PER_MINUTE - BROWSER_RATE_LIMIT_PER_MINUTE, T)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, "br-a", 1, T)).toMatchObject({ ok: false, limit: "minute" });
    // A new minute: browser events are accepted again, and the fold carries both counts into the day row.
    expect((await consumeRateLimit(env.DB, "br-a", 1, new Date("2026-10-20T16:10:00.000Z"), 1)).ok).toBe(true);
    expect(await limitRows("br-a")).toEqual([
      { minute: "2026-10-20T16:10", count: 1, browser: 1 },
      { minute: "day:2026-10-20", count: RATE_LIMIT_PER_MINUTE, browser: BROWSER_RATE_LIMIT_PER_MINUTE },
    ]);
  });

  it("a browser event spends the project's minute and day too", async () => {
    expect((await consumeRateLimit(env.DB, "br-b", RATE_LIMIT_PER_MINUTE, T)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, "br-b", 1, T, 1)).toMatchObject({ ok: false, limit: "minute" });
    await setDay("br-c", DAILY_EVENT_BUDGET - 1, 0);
    expect((await consumeRateLimit(env.DB, "br-c", 1, T, 1)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, "br-c", 1, T)).toMatchObject({ ok: false, limit: "day", firstOverBudget: true });
  });

  it(`allows ${BROWSER_DAILY_BUDGET} browser events a day, then refuses them (only them) until 00:00 UTC`, async () => {
    expect(BROWSER_DAILY_BUDGET).toBe(300);
    await setDay("br-d", 500, BROWSER_DAILY_BUDGET - 1);
    expect((await consumeRateLimit(env.DB, "br-d", 1, T, 1)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, "br-d", 1, T, 1)).toEqual({
      ok: false,
      limit: "browser_day",
      retryAfterSeconds: SECONDS_TO_MIDNIGHT,
      firstOverBudget: true,
    });
    expect(await consumeRateLimit(env.DB, "br-d", 1, T, 1)).toMatchObject({ ok: false, limit: "browser_day", firstOverBudget: false });
    expect((await consumeRateLimit(env.DB, "br-d", 1, T)).ok).toBe(true); // server events are not affected
    expect((await consumeRateLimit(env.DB, "br-d", 1, new Date("2026-10-21T00:00:01.000Z"), 1)).ok).toBe(true);
  });

  it("keeps refusing browser events for the day once their budget ran out, also in another isolate", async () => {
    await setDay("br-e", 0, BROWSER_DAILY_BUDGET - 5);
    expect(await consumeRateLimit(env.DB, "br-e", 10, T, 10)).toMatchObject({ ok: false, limit: "browser_day", firstOverBudget: true });
    expect(await consumeRateLimit(env.DB, "br-e", 1, T, 1)).toMatchObject({ ok: false, limit: "browser_day" });
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count) VALUES ('br-f', 'day:2026-10-20:browser-over', 1)").run();
    expect(await consumeRateLimit(env.DB, "br-f", 1, T, 1)).toMatchObject({ ok: false, limit: "browser_day", firstOverBudget: false });
    expect((await consumeRateLimit(env.DB, "br-f", 1, T)).ok).toBe(true);
  });

  it("a browser batch that does not fit leaves room for a smaller one; a full browser minute is answered from memory", async () => {
    expect(await consumeRateLimit(env.DB, "br-g", BROWSER_RATE_LIMIT_PER_MINUTE + 1, T, BROWSER_RATE_LIMIT_PER_MINUTE + 1)).toMatchObject({
      ok: false,
      limit: "browser_minute",
    });
    expect((await consumeRateLimit(env.DB, "br-g", BROWSER_RATE_LIMIT_PER_MINUTE, T, BROWSER_RATE_LIMIT_PER_MINUTE)).ok).toBe(true);
    const m = meteredDb();
    expect(await consumeRateLimit(m.db, "br-g", 1, T, 1)).toMatchObject({ ok: false, limit: "browser_minute" });
    const statements = m.statements();
    expect(await consumeRateLimit(m.db, "br-g", 1, T, 1)).toMatchObject({ ok: false, limit: "browser_minute" });
    expect(m.statements()).toBe(statements);
    expect((await consumeRateLimit(m.db, "br-g", 1, T)).ok).toBe(true); // server events still reach D1 and pass
  });
});

describe("browser-relayed events on ingest", () => {
  let tok: string;
  let project: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    ({ tok, project } = await mkProject());
  });

  it("past the browser minute: 429 browser_rate_limited with Retry-After, writing nothing; server events still pass", async () => {
    await consumeRateLimit(env.DB, project.id, BROWSER_RATE_LIMIT_PER_MINUTE, T, BROWSER_RATE_LIMIT_PER_MINUTE);
    const m = meteredDb();
    for (let i = 0; i < 2; i++) {
      const e = await refusal(ingestEvents(m.db, project, "t", fromBrowser(), T));
      expect(e.status).toBe(429);
      expect(e.code).toBe("browser_rate_limited");
      expect(e.headers).toEqual({ "retry-after": "30" });
      expect(e.extra).toMatchObject({ retry_after_seconds: 30, hint: expect.any(String) });
      expect(e.message).toContain(String(BROWSER_RATE_LIMIT_PER_MINUTE));
    }
    expect(m.rowsWritten()).toBe(0);
    expect((await ingestEvents(env.DB, project, "t", ok, T)).stored).toBe(1);
  });

  it("past the browser day: 429 browser_daily_budget_exceeded until 00:00 UTC and one critical alert of its own", async () => {
    await setDay(project.id, 400, BROWSER_DAILY_BUDGET);
    for (let i = 0; i < 3; i++) {
      const e = await refusal(ingestEvents(env.DB, project, "t", fromBrowser(), T));
      expect(e.status).toBe(429);
      expect(e.code).toBe("browser_daily_budget_exceeded");
      expect(e.headers).toEqual({ "retry-after": String(SECONDS_TO_MIDNIGHT) });
      expect(e.extra).toMatchObject({ retry_after_seconds: SECONDS_TO_MIDNIGHT, hint: expect.any(String) });
      expect(e.message).toContain(String(BROWSER_DAILY_BUDGET));
      expect(e.message).toContain("00:00 UTC");
    }
    const rows = await env.DB.prepare("SELECT service, component, type, severity, message, metadata FROM events").all();
    expect(rows.results).toEqual([
      {
        service: "vigia",
        component: "browser-budget",
        type: "log",
        severity: "critical",
        message: `Daily budget of ${BROWSER_DAILY_BUDGET} browser-relayed events exceeded; events with metadata.origin "client-error" are rejected until 00:00 UTC`,
        metadata: "{}",
      },
    ]);
    // Later the same day (another minute, the alert already out): refusals write nothing; server events pass.
    const later = new Date("2026-10-20T17:00:00.000Z");
    const m = meteredDb();
    expect((await refusal(ingestEvents(m.db, project, "t", fromBrowser(), later))).code).toBe("browser_daily_budget_exceeded");
    expect(m.rowsWritten()).toBe(0);
    expect((await ingestEvents(env.DB, project, "t", ok, later)).stored).toBe(1);
  });

  it("stores their text reduced: message clipped to 300 chars on one line, no stack, only the relay's metadata keys", async () => {
    const message = "first line\r\n\n\tsecond " + "x".repeat(400);
    const r = await ingest(tok, fromBrowser({
      message,
      stack: "Error: x\n    at y (a.ts:1:1)",
      ref: "abcd1234",
      metadata: { origin: "client-error", path: "/leads/:id", digest: "4021853245", ref: "r1", route: "/leads/[id]", user: "juan", extra: { a: 1 } },
    }));
    expect(r.status).toBe(202);
    const row = await lastEvent();
    expect(row.message).toBe(("first line second " + "x".repeat(400)).slice(0, 300));
    expect(row.stack).toBeNull();
    expect(row.ref).toBe("abcd1234");
    expect(Object.keys(JSON.parse(row.metadata)).sort()).toEqual(["digest", "origin", "path", "ref", "route"]);
  });

  it("the 300-char clip does not leak a partial email", async () => {
    await ingest(tok, fromBrowser({ message: "a".repeat(290) + " juan.perez@example.com and more text after it" }));
    const msg = (await lastEvent()).message as string;
    expect(msg).not.toContain("juan.perez");
    expect(msg.length).toBeLessThanOrEqual(300);
  });

  it("only metadata.origin exactly 'client-error' marks an event as browser-relayed", async () => {
    for (const origin of ["client-error ", "Client-Error", "server", 1]) {
      await ingest(tok, { ...ok, stack: "Error: kept", metadata: { origin, user_role: "admin" } });
      const row = await lastEvent();
      expect(row.stack, String(origin)).toBe("Error: kept");
      expect(JSON.parse(row.metadata), String(origin)).toHaveProperty("user_role");
    }
    expect(await limitRows(project.id)).toEqual(expect.arrayContaining([expect.objectContaining({ browser: 0 })]));
  });

  it("queries expose source per event and per group sample (REST and MCP)", async () => {
    const browser = (await json(await ingest(tok, fromBrowser({ message: "browser failure" })))).ids[0];
    const server = (await json(await ingest(tok, { ...ok, message: "server failure", metadata: { path: "/api/x" } }))).ids[0];

    const { events } = await json(await agent("/api/v1/events?project=shop"));
    const sourceOf = Object.fromEntries(events.map((e: any) => [e.id, e.source]));
    expect(sourceOf).toEqual({ [browser]: "browser", [server]: "server" });
    expect((await json(await agent(`/api/v1/events/${browser}`))).source).toBe("browser");
    expect((await json(await agent(`/api/v1/events/${server}`))).source).toBe("server");

    const { groups } = await json(await agent("/api/v1/events/groups?project=shop"));
    const bySample = Object.fromEntries(groups.map((g: any) => [g.message, [g.sample_event_id, g.sample_source]]));
    expect(bySample).toEqual({ "browser failure": [browser, "browser"], "server failure": [server, "server"] });

    const transport = new StreamableHTTPClientTransport(new URL("https://vigia.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
      fetch: (url, init) => exports.default.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    const text = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);
    expect((await text("list_events", { project: "shop" })).events.map((e: any) => e.source).sort()).toEqual(["browser", "server"]);
    expect((await text("get_event", { id: browser })).source).toBe("browser");
    expect((await text("list_event_groups", { project: "shop" })).groups.map((g: any) => g.sample_source).sort()).toEqual(["browser", "server"]);
  });

  it("a group whose events were not stored has no sample and no sample source", async () => {
    await env.DB.prepare(
      `INSERT INTO event_counters (fingerprint, hour, project_id, environment, service, component, type, message, severity_rank, count, first_at, last_at)
       VALUES ('0123456789abcdef', ?, ?, NULL, 'web', 'home', 'error', 'counted only', 3, 5, ?, ?)`,
    )
      .bind(new Date().toISOString().slice(0, 13), project.id, new Date().toISOString(), new Date().toISOString())
      .run();
    const { groups } = await json(await agent("/api/v1/events/groups?project=shop"));
    expect(groups[0]).toMatchObject({ message: "counted only", sample_event_id: null, sample_source: null });
  });
});
