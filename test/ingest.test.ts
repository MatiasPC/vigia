import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DAILY_EVENT_BUDGET, RATE_LIMIT_PER_MINUTE } from "../src/config";
import type { ProjectRow } from "../src/env";
import { ApiError } from "../src/http/errors";
import { ingestEvents } from "../src/services/ingest";
import { consumeRateLimit } from "../src/services/ratelimit";
import { AGENT_TOKEN, api, meteredDb, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const ingest = (token: string, body: unknown) => api("/api/v1/events", { method: "POST", token, body });
const err = async (r: Response) => ((await r.json()) as any).error;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) n FROM ${table}`).first<{ n: number }>())!.n;
const lastEvent = () => env.DB.prepare("SELECT * FROM events ORDER BY rowid DESC LIMIT 1").first<any>();

async function mkProject(slug = "shop"): Promise<string> {
  const b = (await (await agent("/api/v1/projects", "POST", { slug, name: slug })).json()) as any;
  return b.ingest_token.token;
}

const ok = { service: "bot", component: "whatsapp-send", type: "error", message: "boom" };

// Fixed clock for limiter tests: 30 s into a minute, 7 h 50 min 30 s before the next 00:00 UTC.
const T = new Date("2026-10-20T16:09:30.000Z");
const SECONDS_TO_MIDNIGHT = 7 * 3600 + 50 * 60 + 30;
const projectRow = async () => (await env.DB.prepare("SELECT * FROM projects WHERE slug = 'shop'").first<ProjectRow>())!;
const setDay = (projectId: string, n: number) =>
  env.DB.prepare(
    "INSERT INTO rate_limits (project_id, minute, count) VALUES (?, 'day:2026-10-20', ?) ON CONFLICT(project_id, minute) DO UPDATE SET count = excluded.count",
  )
    .bind(projectId, n)
    .run();
const limitRows = async (projectId: string) =>
  (await env.DB.prepare("SELECT minute, count FROM rate_limits WHERE project_id = ? ORDER BY minute").bind(projectId).all()).results;

/** Awaits an ingest that must be refused and returns its ApiError. */
async function refusal(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("expected the ingest to be refused");
}

describe("event ingestion", () => {
  let tok: string;
  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
  });

  it("stores a shop-shaped event with context and returns ids", async () => {
    const r = await ingest(tok, {
      project: "shop",
      service: "bot",
      component: "whatsapp-send",
      type: "error",
      severity: "critical",
      message: "Graph API 401 OAuthException code 190",
      stack: "Error: x\n    at send (src/bot.ts:1:1)",
      ref: "a1b2c3d4",
      environment: "production",
      release: "abc123",
      occurred_at: new Date().toISOString(),
      metadata: { waMessageId: "wamid.HBgM", path: "/api/whatsapp/webhook" },
    });
    expect(r.status).toBe(202);
    expect(await r.json()).toEqual({ accepted: 1, stored: 1, ids: [expect.stringMatching(/^evt_/)], refs: ["a1b2c3d4"] });
    const row = await lastEvent();
    expect(row).toMatchObject({ service: "bot", component: "whatsapp-send", severity: "critical", ref: "a1b2c3d4", environment: "production", release: "abc123" });
    expect(row.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.parse(row.metadata).path).toBe("/api/whatsapp/webhook");
  });

  it("accepts a minimal event and fills defaults", async () => {
    const r = await ingest(tok, ok);
    expect(r.status).toBe(202);
    const row = await lastEvent();
    expect(row.severity).toBe("error");
    expect(row.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(row.occurred_at).toBe(row.received_at);
    const log = await ingest(tok, { ...ok, type: "log" });
    expect(log.status).toBe(202);
    expect((await lastEvent()).severity).toBe("info");
  });

  it("auto-registers unknown components as undocumented without clobbering documented ones", async () => {
    await agent("/api/v1/projects/shop/components", "PUT", { components: [{ service: "bot", component: "whatsapp-send", description: "Sends messages" }] });
    await ingest(tok, [ok, { ...ok, component: "new-thing" }]);
    const { components } = (await (await agent("/api/v1/projects/shop/components")).json()) as any;
    expect(components.find((c: any) => c.component === "whatsapp-send")).toMatchObject({ documented: true, description: "Sends messages" });
    expect(components.find((c: any) => c.component === "new-thing")).toMatchObject({ documented: false });
  });

  it("agent token -> 403 wrong_token_type; revoked ingest token -> 401 invalid_token", async () => {
    const a = await ingest(AGENT_TOKEN, ok);
    expect(a.status).toBe(403);
    expect((await err(a)).code).toBe("wrong_token_type");
    const t = (await (await agent("/api/v1/projects/shop/tokens", "POST", { label: "x" })).json()) as any;
    await agent(`/api/v1/projects/shop/tokens/${t.id}`, "DELETE");
    const r = await ingest(t.token, ok);
    expect(r.status).toBe(401);
    expect((await err(r)).code).toBe("invalid_token");
  });

  it("project mismatch -> 403 project_mismatch", async () => {
    const r = await ingest(tok, { ...ok, project: "other" });
    expect(r.status).toBe(403);
    expect((await err(r)).code).toBe("project_mismatch");
    expect(await count("events")).toBe(0);
  });

  it("one bad event rejects the whole batch naming the index", async () => {
    const r = await ingest(tok, [ok, { ...ok, occurred_at: "yesterday" }]);
    expect(r.status).toBe(422);
    expect((await err(r)).field).toBe("[1].occurred_at");
    expect(await count("events")).toBe(0);
    const single = await ingest(tok, { ...ok, occurred_at: "yesterday" });
    expect((await err(single)).field).toBe("occurred_at");
  });

  it("treats null optional fields like absent ones", async () => {
    const r = await ingest(tok, { ...ok, project: null, severity: null, stack: null, ref: null, environment: null, release: null, occurred_at: null, metadata: null });
    expect(r.status).toBe(202);
    const body = (await r.json()) as any;
    expect(body.refs[0]).toMatch(/^[0-9a-f]{8}$/);
    const row = await lastEvent();
    expect(row).toMatchObject({ severity: "error", stack: null, environment: null, release: null, metadata: "{}" });
    const got = (await (await agent(`/api/v1/events/${body.ids[0]}`)).json()) as any;
    expect(got.release).toBeNull();
  });

  it("normalizes Next route patterns in service/component instead of rejecting", async () => {
    const r = await ingest(tok, { ...ok, component: "render:/leads/[id]" });
    expect(r.status).toBe(202);
    expect((await lastEvent()).component).toBe("render:/leads/:id");
    const { components } = (await (await agent("/api/v1/projects/shop/components")).json()) as any;
    expect(components.find((c: any) => c.component === "render:/leads/:id")).toMatchObject({ documented: false });
  });

  it("keeps emails and long digit runs out of event names, counters and the catalog", async () => {
    const r = await ingest(tok, { ...ok, service: "web", component: "client:/pacientes/30123456/juan@gmail.com" });
    expect(r.status).toBe(202);
    const masked = "client:/pacientes/:num/:email";
    expect((await lastEvent()).component).toBe(masked);
    const counter = await env.DB.prepare("SELECT component FROM event_counters").first<{ component: string }>();
    expect(counter!.component).toBe(masked);
    const { components } = (await (await agent("/api/v1/projects/shop/components")).json()) as any;
    expect(components.map((c: any) => c.component)).toEqual([masked]);
  });

  it("redacts environment and release, and truncates over-length environment, release and ref instead of rejecting", async () => {
    const r = await ingest(tok, { ...ok, environment: "prod/juan@gmail.com", release: "build-5491155551234 by ana@example.com" });
    expect(r.status).toBe(202);
    expect(await lastEvent()).toMatchObject({ environment: "prod/[email]", release: "build-5491155551234 by [email]" });

    const long = await ingest(tok, { ...ok, environment: "e".repeat(40), release: "r".repeat(100), ref: "f".repeat(100) });
    expect(long.status).toBe(202);
    const body = (await long.json()) as any;
    expect(body.refs).toEqual(["f".repeat(64)]);
    expect(await lastEvent()).toMatchObject({ environment: "e".repeat(32), release: "r".repeat(64), ref: "f".repeat(64) });
  });

  it("replaces a malformed ref with a fresh short ref", async () => {
    for (const ref of ["bad ref!", "", "juan@gmail.com"]) {
      const r = await ingest(tok, { ...ok, ref });
      expect(r.status).toBe(202);
      const [got] = ((await r.json()) as any).refs;
      expect(got).toMatch(/^[0-9a-f]{8}$/);
      expect((await lastEvent()).ref).toBe(got);
    }
  });

  it("still rejects a name with nothing usable, with the field", async () => {
    const r = await ingest(tok, { ...ok, component: "!!!" });
    expect(r.status).toBe(422);
    expect((await err(r)).field).toBe("component");
  });

  it("keeps catalog names strict", async () => {
    const r = await agent("/api/v1/projects/shop/components", "PUT", { components: [{ service: "web", component: "render:/leads/[id]", description: "d" }] });
    expect(r.status).toBe(422);
  });

  it("rejects heartbeats and unknown types with guidance", async () => {
    const r = await ingest(tok, { ...ok, type: "heartbeat" });
    expect(r.status).toBe(422);
    const e = await err(r);
    expect(e.code).toBe("invalid_field");
    expect(e.field).toBe("type");
    expect(e.message).toBe("heartbeats are not events; see /integrate.md");
  });

  it("51 events -> 422 batch_too_large; [] -> 422 empty_batch; 300 KB -> 413; not JSON -> 400", async () => {
    const big = await ingest(tok, Array.from({ length: 51 }, () => ok));
    expect(big.status).toBe(422);
    expect((await err(big)).code).toBe("batch_too_large");
    const empty = await ingest(tok, []);
    expect(empty.status).toBe(422);
    expect((await err(empty)).code).toBe("empty_batch");
    const huge = await api("/api/v1/events", { method: "POST", token: tok, rawBody: JSON.stringify({ ...ok, message: "x".repeat(300 * 1024) }), headers: { "content-type": "application/json" } });
    expect(huge.status).toBe(413);
    expect((await err(huge)).code).toBe("payload_too_large");
    const bad = await api("/api/v1/events", { method: "POST", token: tok, rawBody: "{nope", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400);
    expect((await err(bad)).code).toBe("invalid_json");
    expect(await count("events")).toBe(0);
  });

  it("truncates oversize fields instead of rejecting", async () => {
    const r = await ingest(tok, { ...ok, message: "😀".repeat(5000), stack: "x".repeat(100_000) });
    expect(r.status).toBe(202);
    const row = await lastEvent();
    expect([...row.message].length).toBeLessThanOrEqual(1024);
    expect(row.stack.length).toBe(16384);
  });

  it("redacts PII the client missed (stack, nested metadata, wa_id)", async () => {
    await ingest(tok, {
      ...ok,
      message: "failed for juan@example.com",
      stack: "Error at user maria@example.com in node_modules/@supabase/x.js",
      metadata: { wa_id: "5491155551234", ctx: { phone: "+54 9 11 5555 1234" }, note: { text: "x", note: "call 5491155551234" } },
    });
    const row = await lastEvent();
    expect(row.message).toContain("[email]");
    expect(row.stack).toContain("[email]");
    expect(row.stack).toContain("node_modules/@supabase/x.js");
    const meta = JSON.parse(row.metadata);
    expect(meta.wa_id).toBe("[redacted]");
    expect(meta.ctx).toBe('{"phone":"[redacted]"}');
    expect(meta.note).toBe('{"text":"[redacted]","note":"call [num]"}');
  });

  it("replaces skewed occurred_at with received_at", async () => {
    for (const occurred_at of ["2099-01-01T00:00:00Z", "1999-01-01T00:00:00Z"]) {
      await ingest(tok, { ...ok, occurred_at });
      const row = await lastEvent();
      expect(row.occurred_at).toBe(row.received_at);
    }
    const recent = new Date(Date.now() - 3600_000).toISOString();
    await ingest(tok, { ...ok, occurred_at: recent });
    expect((await lastEvent()).occurred_at).toBe(recent);
  });

  it("storm: 310 events in one minute -> 429 past the limit, at most 20 stored, exact counters for the accepted", async () => {
    const project = await projectRow();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      const body = Array.from({ length: 10 }, (_, j) => ({ ...ok, message: `timeout after ${i * 10 + j} ms` }));
      try {
        await ingestEvents(env.DB, project, "t", body, T);
        statuses.push(202);
      } catch (e) {
        expect((e as ApiError).headers).toEqual({ "retry-after": "30" });
        statuses.push((e as ApiError).status);
      }
    }
    const accepted = RATE_LIMIT_PER_MINUTE / 10;
    expect(statuses).toEqual([...Array(accepted).fill(202), ...Array(31 - accepted).fill(429)]);
    expect(await count("events")).toBe(20);
    const c = await env.DB.prepare("SELECT SUM(count) n, COUNT(*) rows FROM event_counters").first<{ n: number; rows: number }>();
    expect(c!.n).toBe(RATE_LIMIT_PER_MINUTE);
    expect(c!.rows).toBe(1);
  });

  it("returns null ids for counted-only events and keeps max severity", async () => {
    const body = Array.from({ length: 22 }, (_, i) => ({ ...ok, severity: i === 21 ? "critical" : "warning" }));
    const r = (await (await ingest(tok, body)).json()) as any;
    expect(r).toMatchObject({ accepted: 22, stored: 20 });
    expect(r.ids.slice(0, 20).every((x: any) => typeof x === "string")).toBe(true);
    expect(r.ids.slice(20)).toEqual([null, null]);
    expect(r.refs).toHaveLength(22);
    const c = await env.DB.prepare("SELECT severity_rank, count FROM event_counters").first<any>();
    expect(c).toMatchObject({ severity_rank: 4, count: 22 });
  });

  it("answers 429 with Retry-After once the minute budget is spent", async () => {
    const project = await env.DB.prepare("SELECT id FROM projects").first<{ id: string }>();
    // Burn the whole budget for the current minute (retry once if the clock rolls over between steps).
    for (let attempt = 0; attempt < 2; attempt++) {
      await consumeRateLimit(env.DB, project!.id, RATE_LIMIT_PER_MINUTE, new Date());
      const r = await ingest(tok, ok);
      if (r.status !== 429) continue;
      const retry = Number(r.headers.get("retry-after"));
      expect(retry).toBeGreaterThan(0);
      const e = await err(r);
      expect(e.code).toBe("rate_limited");
      expect(e.retry_after_seconds).toBe(retry);
      expect(e.message).toContain(String(RATE_LIMIT_PER_MINUTE));
      expect(await count("events")).toBe(0);
      return;
    }
    throw new Error("never saw a 429");
  });

  it("over the daily budget: 429 daily_budget_exceeded with Retry-After to 00:00 UTC, and one critical alert event", async () => {
    const project = await projectRow();
    await setDay(project.id, DAILY_EVENT_BUDGET);
    for (let i = 0; i < 3; i++) {
      const e = await refusal(ingestEvents(env.DB, project, "t", ok, T));
      expect(e.status).toBe(429);
      expect(e.code).toBe("daily_budget_exceeded");
      expect(e.headers).toEqual({ "retry-after": String(SECONDS_TO_MIDNIGHT) });
      expect(e.extra).toMatchObject({ retry_after_seconds: SECONDS_TO_MIDNIGHT, hint: expect.any(String) });
      expect(e.message).toContain(String(DAILY_EVENT_BUDGET));
      expect(e.message).toContain("00:00 UTC");
    }
    const rows = await env.DB.prepare("SELECT service, component, type, severity, message FROM events").all();
    expect(rows.results).toEqual([
      {
        service: "vigia",
        component: "ingest-budget",
        type: "log",
        severity: "critical",
        message: `Daily ingest budget of ${DAILY_EVENT_BUDGET} events exceeded; events are rejected until 00:00 UTC`,
      },
    ]);
  });

  it("a 429 writes nothing to D1, for the minute limit and the daily budget", async () => {
    const project = await projectRow();
    const m = meteredDb();
    await ingestEvents(m.db, project, "t", ok, T); // accepted: proves the meter sees D1's writes
    expect(m.rowsWritten()).toBeGreaterThan(0);
    await consumeRateLimit(env.DB, project.id, RATE_LIMIT_PER_MINUTE - 1, T);
    let written = m.rowsWritten();
    for (let i = 0; i < 2; i++) expect((await refusal(ingestEvents(m.db, project, "t", ok, T))).code).toBe("rate_limited");
    expect(m.rowsWritten()).toBe(written);

    // Later the same day, over budget, after the day's alert already went out (another isolate sent it).
    await setDay(project.id, DAILY_EVENT_BUDGET);
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count) VALUES (?, 'day:2026-10-20:over', 1)").bind(project.id).run();
    const later = new Date("2026-10-20T17:00:00.000Z");
    written = m.rowsWritten();
    for (let i = 0; i < 2; i++) expect((await refusal(ingestEvents(m.db, project, "t", ok, later))).code).toBe("daily_budget_exceeded");
    expect(m.rowsWritten()).toBe(written);
    expect(await count("events")).toBe(1); // only the accepted one; no alert (it already went out)
  });


  it("does not leak a partial email cut by the message limit", async () => {
    await ingest(tok, { ...ok, message: "a".repeat(1004) + " juan.perez@example.com done" });
    const msg = (await lastEvent()).message as string;
    expect(msg).not.toContain("@example");
    expect(msg).not.toContain("juan.perez");
    expect([...msg].length).toBeLessThanOrEqual(1024);
  });

  it("handles a 200 KB metadata value quickly and stores at most 300 chars", async () => {
    const started = Date.now();
    const r = await ingest(tok, { ...ok, metadata: { blob: "2000-01-01 ".repeat(18_000), nested: { deep: "x@y ".repeat(10_000) } } });
    expect(r.status).toBe(202);
    expect(Date.now() - started).toBeLessThan(1000);
    const meta = JSON.parse((await lastEvent()).metadata);
    expect(meta.blob.length).toBeLessThanOrEqual(300);
  });

  it("samples per fingerprint-hour atomically across a mixed batch", async () => {
    const hourH = new Date(Date.now() - 1000).toISOString();
    const prevHour = new Date(Date.parse(hourH) - 3_600_000).toISOString();
    const A = { ...ok, message: "alpha failure", occurred_at: hourH };
    const B = { ...ok, message: "beta failure", occurred_at: hourH };
    expect((await ingest(tok, Array.from({ length: 15 }, () => A))).status).toBe(202);
    const body = [A, A, B, A, A, { ...A, occurred_at: prevHour }, A, A, B, A];
    const r = (await (await ingest(tok, body)).json()) as any;
    const isStored = r.ids.map((x: string | null) => x !== null);
    // A@H: 7 events at input indexes 0,1,3,4,6,7,9 -> only the first 5 fit (15 already counted)
    expect(isStored).toEqual([true, true, true, true, true, true, true, false, true, false]);
    expect(r.stored).toBe(8);
    const rows = await env.DB.prepare("SELECT message, substr(occurred_at,1,13) h, COUNT(*) n FROM events GROUP BY message, h").all<any>();
    const byKey = Object.fromEntries(rows.results.map((x) => [`${x.message}|${x.h}`, x.n]));
    expect(byKey[`alpha failure|${hourH.slice(0, 13)}`]).toBe(20);
    expect(byKey[`beta failure|${hourH.slice(0, 13)}`]).toBe(2);
    expect(byKey[`alpha failure|${prevHour.slice(0, 13)}`]).toBe(1);
    const c = await env.DB.prepare("SELECT SUM(count) n FROM event_counters").first<{ n: number }>();
    expect(c!.n).toBe(25);
  });

  it("separates environments into different fingerprints", async () => {
    await ingest(tok, [{ ...ok, environment: "production" }, { ...ok, environment: "staging" }]);
    expect(await count("event_counters")).toBe(2);
  });
});

describe("rate limit and daily budget", () => {
  beforeEach(resetDb);

  it("allows 60 events a minute, resets each minute, and folds closed minutes into one day row", async () => {
    expect(await consumeRateLimit(env.DB, "rl-a", RATE_LIMIT_PER_MINUTE, T)).toEqual({ ok: true });
    expect(await consumeRateLimit(env.DB, "rl-a", 1, T)).toEqual({ ok: false, limit: "minute", retryAfterSeconds: 30, firstOverBudget: false });
    expect((await consumeRateLimit(env.DB, "rl-b", 1, T)).ok).toBe(true);
    expect((await consumeRateLimit(env.DB, "rl-a", RATE_LIMIT_PER_MINUTE, new Date("2026-10-20T16:10:00.000Z"))).ok).toBe(true);
    expect((await consumeRateLimit(env.DB, "rl-a", 5, new Date("2026-10-20T16:25:00.000Z"))).ok).toBe(true);
    expect(await limitRows("rl-a")).toEqual([
      { minute: "2026-10-20T16:25", count: 5 },
      { minute: "day:2026-10-20", count: 2 * RATE_LIMIT_PER_MINUTE },
    ]);
    // A new UTC day starts from zero and drops the previous day's rows.
    expect((await consumeRateLimit(env.DB, "rl-a", 1, new Date("2026-10-21T00:00:30.000Z"))).ok).toBe(true);
    expect(await limitRows("rl-a")).toEqual([{ minute: "2026-10-21T00:00", count: 1 }]);
  });

  it("counts the current minute toward the daily budget, allows exactly the budget, then refuses until 00:00 UTC", async () => {
    await setDay("rl-c", DAILY_EVENT_BUDGET - 20);
    expect((await consumeRateLimit(env.DB, "rl-c", 10, T)).ok).toBe(true);
    expect((await consumeRateLimit(env.DB, "rl-c", 10, T)).ok).toBe(true);
    const over = await consumeRateLimit(env.DB, "rl-c", 1, T);
    expect(over).toEqual({ ok: false, limit: "day", retryAfterSeconds: SECONDS_TO_MIDNIGHT, firstOverBudget: true });
    expect(await consumeRateLimit(env.DB, "rl-c", 1, T)).toMatchObject({ ok: false, limit: "day", firstOverBudget: false });
    expect((await consumeRateLimit(env.DB, "rl-c", 1, new Date("2026-10-21T00:00:01.000Z"))).ok).toBe(true);
  });

  it("keeps refusing for the rest of the day once the budget ran out, even when the batch that ran out was large", async () => {
    await setDay("rl-d", DAILY_EVENT_BUDGET - 10);
    expect(await consumeRateLimit(env.DB, "rl-d", 50, T)).toMatchObject({ ok: false, limit: "day", firstOverBudget: true });
    // Another isolate (no memory of the refusal) sees the day marker in D1.
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count) VALUES ('rl-e', 'day:2026-10-20:over', 1)").run();
    expect(await consumeRateLimit(env.DB, "rl-e", 1, T)).toEqual({
      ok: false,
      limit: "day",
      retryAfterSeconds: SECONDS_TO_MIDNIGHT,
      firstOverBudget: false,
    });
  });

  it("a refused batch that does not fit does not block a smaller one that does", async () => {
    expect((await consumeRateLimit(env.DB, "rl-g", 20, T)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, "rl-g", 50, T)).toMatchObject({ ok: false, limit: "minute" });
    expect((await consumeRateLimit(env.DB, "rl-g", RATE_LIMIT_PER_MINUTE - 20, T)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, "rl-g", 1, T)).toMatchObject({ ok: false, limit: "minute" });
  });

  it("answers a repeated refusal from memory, without touching D1", async () => {
    await consumeRateLimit(env.DB, "rl-f", RATE_LIMIT_PER_MINUTE, T);
    const m = meteredDb();
    expect((await consumeRateLimit(m.db, "rl-f", 1, T)).ok).toBe(false);
    const statements = m.statements();
    expect(statements).toBeGreaterThan(0);
    expect(await consumeRateLimit(m.db, "rl-f", 1, new Date("2026-10-20T16:09:59.000Z"))).toMatchObject({ ok: false, limit: "minute", retryAfterSeconds: 1 });
    expect(m.statements()).toBe(statements);
  });
});
