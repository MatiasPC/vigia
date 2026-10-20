import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { RATE_LIMIT_EVENTS_PER_MINUTE } from "../src/config";
import { consumeRateLimit } from "../src/services/ratelimit";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const ingest = (token: string, body: unknown) => api("/api/v1/events", { method: "POST", token, body });
const err = async (r: Response) => ((await r.json()) as any).error;
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) n FROM ${table}`).first<{ n: number }>())!.n;
const lastEvent = () => env.DB.prepare("SELECT * FROM events ORDER BY rowid DESC LIMIT 1").first<any>();

async function mkProject(slug = "adp"): Promise<string> {
  const b = (await (await agent("/api/v1/projects", "POST", { slug, name: slug })).json()) as any;
  return b.ingest_token.token;
}

const ok = { service: "bot", component: "whatsapp-send", type: "error", message: "boom" };
const batchOf50 = (tag = "a") => Array.from({ length: 50 }, (_, i) => ({ ...ok, message: `${tag} failure ${"x".repeat(i)}q${i}` }));

describe("event ingestion", () => {
  let tok: string;
  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
  });

  it("stores an adp-shaped event with context and returns ids", async () => {
    const r = await ingest(tok, {
      project: "adp",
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
    await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "bot", component: "whatsapp-send", description: "Sends messages" }] });
    await ingest(tok, [ok, { ...ok, component: "new-thing" }]);
    const { components } = (await (await agent("/api/v1/projects/adp/components")).json()) as any;
    expect(components.find((c: any) => c.component === "whatsapp-send")).toMatchObject({ documented: true, description: "Sends messages" });
    expect(components.find((c: any) => c.component === "new-thing")).toMatchObject({ documented: false });
  });

  it("agent token -> 403 wrong_token_type; revoked ingest token -> 401 invalid_token", async () => {
    const a = await ingest(AGENT_TOKEN, ok);
    expect(a.status).toBe(403);
    expect((await err(a)).code).toBe("wrong_token_type");
    const t = (await (await agent("/api/v1/projects/adp/tokens", "POST", { label: "x" })).json()) as any;
    await agent(`/api/v1/projects/adp/tokens/${t.id}`, "DELETE");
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
    const { components } = (await (await agent("/api/v1/projects/adp/components")).json()) as any;
    expect(components.find((c: any) => c.component === "render:/leads/:id")).toMatchObject({ documented: false });
  });

  it("still rejects a name with nothing usable, with the field", async () => {
    const r = await ingest(tok, { ...ok, component: "!!!" });
    expect(r.status).toBe(422);
    expect((await err(r)).field).toBe("component");
  });

  it("keeps catalog names strict", async () => {
    const r = await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "web", component: "render:/leads/[id]", description: "d" }] });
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

  it("groups storms: counts everything, stores at most 20 per fingerprint-hour", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await ingest(tok, Array.from({ length: 50 }, (_, j) => ({ ...ok, message: `timeout after ${i * 50 + j} ms` })));
      expect(r.status).toBe(202);
    }
    expect(await count("events")).toBe(20);
    const c = await env.DB.prepare("SELECT SUM(count) n, COUNT(*) rows FROM event_counters").first<{ n: number; rows: number }>();
    expect(c!.n).toBe(150);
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
      await consumeRateLimit(env.DB, project!.id, RATE_LIMIT_EVENTS_PER_MINUTE, new Date());
      const r = await ingest(tok, ok);
      if (r.status !== 429) continue;
      const retry = Number(r.headers.get("retry-after"));
      expect(retry).toBeGreaterThan(0);
      const e = await err(r);
      expect(e.code).toBe("rate_limited");
      expect(e.retry_after_seconds).toBe(retry);
      expect(e.message).toContain(String(RATE_LIMIT_EVENTS_PER_MINUTE));
      expect(await count("events")).toBe(0);
      return;
    }
    throw new Error("never saw a 429");
  });

  it("consumeRateLimit: 300 ok, 301 not, new minute resets, old rows pruned", async () => {
    const t = new Date("2026-10-20T16:09:30.000Z");
    expect(await consumeRateLimit(env.DB, "p1", 300, t)).toEqual({ ok: true, retryAfterSeconds: 30 });
    const over = await consumeRateLimit(env.DB, "p1", 1, t);
    expect(over.ok).toBe(false);
    expect(over.retryAfterSeconds).toBeGreaterThan(0);
    expect((await consumeRateLimit(env.DB, "p2", 1, t)).ok).toBe(true);
    const next = new Date("2026-10-20T16:10:00.000Z");
    expect((await consumeRateLimit(env.DB, "p1", 300, next)).ok).toBe(true);
    const later = new Date("2026-10-20T16:25:00.000Z");
    expect((await consumeRateLimit(env.DB, "p1", 5, later)).ok).toBe(true);
    const rows = await env.DB.prepare("SELECT minute FROM rate_limits WHERE project_id = 'p1' ORDER BY minute").all<{ minute: string }>();
    expect(rows.results.map((r) => r.minute)).toEqual(["2026-10-20T16:25"]);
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
