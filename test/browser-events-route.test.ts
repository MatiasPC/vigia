import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_DAILY_BUDGET, BROWSER_RATE_LIMIT_PER_MINUTE, MAX_ENVIRONMENT_CHARS } from "../src/config";
import worker from "../src/index";
import { resetBrowserKeyCache } from "../src/services/browser-keys";
import { AGENT_TOKEN, ORIGIN, api, meteredDb, resetDb } from "./helpers";

const SITE = "https://shop.example.com";
const URL_PATH = "/api/v1/browser-events";
const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const json = async (r: Response) => (await r.json()) as any;
const lastEvent = () => env.DB.prepare("SELECT * FROM events WHERE service = 'web' ORDER BY rowid DESC LIMIT 1").first<any>();
const writes = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first<{ n: number }>())!.n;

// Fixed clock: 30 s into a minute, 7 h 50 min 30 s before the next 00:00 UTC.
const T = new Date("2026-10-20T16:09:30.000Z");
const SECONDS_TO_MIDNIGHT = 7 * 3600 + 50 * 60 + 30;

interface SendOpts {
  origin?: string | null;
  db?: D1Database;
  raw?: string;
  method?: string;
  contentType?: string;
}

/** Sends through the worker's own fetch (same isolate: shares the key cache and the refusal memo), awaiting waitUntil work. */
async function send(body: unknown, { origin = SITE, db, raw, method = "POST", contentType = "text/plain;charset=UTF-8" }: SendOpts = {}) {
  const headers: Record<string, string> = {};
  if (method === "POST") headers["content-type"] = contentType;
  if (origin !== null) headers.origin = origin;
  const captured: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => captured.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const req = new Request(`${ORIGIN}${URL_PATH}`, { method, headers, body: method === "POST" ? (raw ?? JSON.stringify(body)) : undefined });
  const res = await worker.fetch(req, db ? { ...env, DB: db } : env, ctx);
  await Promise.all(captured);
  return Object.assign(res, { waited: captured.length });
}

let key: string;
let keyId: string;
let projectId: string;

async function makeKey(origins = [SITE]): Promise<{ id: string; key: string }> {
  return json(await agent("/api/v1/projects/shop/browser-keys", "POST", { allowed_origins: origins }));
}

const frame = (extra: Record<string, unknown> = {}) => ({ fn: "render", file: `${SITE}/assets/app.js`, line: 10, col: 5, ...extra });
const event = (extra: Record<string, unknown> = {}) => ({ key, message: "TypeError: x is undefined", path: "/cart", ...extra });

function expectPause(res: Response, atLeast = 3600) {
  const pause = Number(res.headers.get("x-vigia-pause"));
  expect(pause).toBeGreaterThanOrEqual(atLeast);
  const retry = res.headers.get("retry-after");
  if (retry !== null) expect(pause).toBeGreaterThanOrEqual(Number(retry));
  return pause;
}

describe("POST /api/v1/browser-events", () => {
  beforeEach(async () => {
    await resetDb();
    resetBrowserKeyCache();
    await agent("/api/v1/projects", "POST", { slug: "shop", name: "Shop" });
    projectId = (await env.DB.prepare("SELECT id FROM projects WHERE slug = 'shop'").first<{ id: string }>())!.id;
    ({ id: keyId, key } = await makeKey());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("accepts a keyed event from an allowed origin: 204 with CORS, stored as a browser event with the hub-built stack", async () => {
    const res = await send(
      event({
        kind: "unhandledrejection",
        release: "abc1234",
        frames: [frame({ file: `${SITE}/assets/app.js?v=3#x` }), frame({ fn: undefined, line: 2, col: 7 }), frame({ file: "https://cdn.example.net/x.js" })],
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(res.headers.get("vary")?.toLowerCase()).toContain("origin");
    expect(res.headers.get("x-vigia-pause")).toBeNull();
    const row = await lastEvent();
    expect(row).toMatchObject({ service: "web", component: "browser", type: "error", severity: "error", environment: "production", release: "abc1234" });
    expect(row.stack).toBe("    at render (/assets/app.js:10:5)\n    at <anonymous> (/assets/app.js:2:7)");
    expect(JSON.parse(row.metadata)).toEqual({ origin: "client-error", path: "/cart", kind: "unhandledrejection", via: "browser-key" });

    const events = (await json(await agent("/api/v1/events?project=shop&service=web"))).events;
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe("browser");
    const issues = (await json(await agent("/api/v1/issues?project=shop&service=web"))).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0].source).toBe("browser");
  });

  it("accepts application/json too; kind defaults to error, environment is cut by the existing rules", async () => {
    const res = await send(event({ environment: "s".repeat(100) }), { contentType: "application/json" });
    expect(res.status).toBe(204);
    const row = await lastEvent();
    expect(row.environment).toBe("s".repeat(MAX_ENVIRONMENT_CHARS));
    expect(JSON.parse(row.metadata).kind).toBe("error");
    expect(row.stack).toBeNull(); // no valid frames: no stack
  });

  it("path: query and hash stripped, cut to 200 chars, anything not starting with / becomes /", async () => {
    const cases: [unknown, string][] = [
      ["/a/b?token=secret#frag", "/a/b"],
      ["/" + "p".repeat(300), "/" + "p".repeat(199)],
      ["https://evil.example/x", "/"],
      ["", "/"],
      [undefined, "/"],
      [42, "/"],
    ];
    for (const [path, stored] of cases) {
      const res = await send(event({ path, message: `path case ${stored.length} ${String(path).slice(0, 10)}` }));
      expect(res.status, String(path)).toBe(204);
      expect(JSON.parse((await lastEvent()).metadata).path, String(path)).toBe(stored);
    }
  });

  it("drops every invalid frame (Review Focus #3) and keeps at most 10", async () => {
    const bad = [
      frame({ file: "https://evil.example.com/app.js" }), // another origin
      frame({ file: `${SITE}.evil.com/app.js` }), // look-alike origin
      frame({ file: "data:text/javascript,alert(1)" }), // data: URL
      frame({ file: `data:text/html,<img src=x onerror="alert(1)">` }),
      frame({ file: `blob:${SITE}/<img src=x onerror="alert(1)"> it's "quoted"` }), // same-origin blob: (opaque path)
      frame({ file: `blob:${SITE}/0f9c2b1e-1111-4a2b-9c3d-123456789abc` }),
      frame({ file: `filesystem:${SITE}/temporary/app.js` }), // filesystem: URL
      frame({ file: "javascript:alert(1)" }),
      frame({ file: "not a url" }),
      frame({ file: "http://shop.example.com/app.js" }), // same host, other scheme
      frame({ line: 1_000_001 }), // huge line
      frame({ col: 1e12 }),
      frame({ line: 0 }),
      frame({ line: 1.5 }),
      frame({ line: "10" }),
      frame({ fn: '<img src=x onerror="alert(1)">' }), // HTML
      frame({ fn: "</script>" }),
      frame({ fn: 'say"hi"' }), // quotes
      frame({ fn: "it's" }),
      frame({ fn: "x".repeat(81) }),
      frame({ fn: 7 }),
      "at evil (https://shop.example.com/a.js:1:1)",
      null,
    ];
    const res = await send(event({ frames: bad }));
    expect(res.status).toBe(204);
    expect((await lastEvent()).stack).toBeNull();

    const twelve = Array.from({ length: 12 }, (_, i) => frame({ fn: `f${i}`, line: i + 1 }));
    expect((await send(event({ frames: twelve, message: "twelve frames" }))).status).toBe(204);
    const lines = ((await lastEvent()).stack as string).split("\n");
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe("    at f0 (/assets/app.js:1:5)");
    expect(lines[9]).toBe("    at f9 (/assets/app.js:10:5)");
  });

  it("drops a same-origin frame whose path is over 200 chars and keeps normal frames", async () => {
    const long = frame({ file: `${SITE}/${"%41".repeat(167)}.js`, fn: "long" }); // 500-char percent-encoded path
    expect((await send(event({ frames: [long, frame({ fn: "ok" })], message: "long path frame" }))).status).toBe(204);
    expect((await lastEvent()).stack).toBe("    at ok (/assets/app.js:10:5)");
  });

  it("an unknown or malformed key gets 403 browser_key_invalid with a pause and no CORS, costing at most one D1 read", async () => {
    const m = meteredDb();
    for (const k of ["vgb_" + "a".repeat(32), "vgb_" + "a".repeat(32), "nope", "vgb_short"]) {
      const res = await send(event({ key: k }), { db: m.db });
      expect(res.status, String(k)).toBe(403);
      expect((await json(res)).error.code).toBe("browser_key_invalid");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expectPause(res);
    }
    // One lookup for the well-formed unknown key (then cached); malformed keys never reach D1.
    expect(m.statements()).toBe(1);
    expect(m.rowsWritten()).toBe(0);
    expect(await writes()).toBe(0);
  });

  it("echoes the matched origin lowercased in access-control-allow-origin, not the raw header", async () => {
    const res = await send(event(), { origin: "https://SHOP.Example.COM" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    const pre = await send(undefined, { method: "OPTIONS", origin: "HTTPS://Shop.example.com" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(SITE);
  });

  it("a disallowed or missing Origin gets 403 origin_not_allowed with a pause and no access-control-allow-origin (Review Focus #5)", async () => {
    const m = meteredDb();
    for (const origin of ["https://evil.example.com", "null", `${SITE}:8443`, null]) {
      const res = await send(event(), { origin, db: m.db });
      expect(res.status, String(origin)).toBe(403);
      expect((await json(res)).error.code).toBe("origin_not_allowed");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expectPause(res);
    }
    expect(m.statements()).toBe(1); // the key lookup, once; a missing Origin is refused before any
    expect(m.rowsWritten()).toBe(0);
    expect(await writes()).toBe(0);
  });

  it("a revoked key stops working once the 60 s cache expires (Review Focus #4)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    expect((await send(event())).status).toBe(204);
    await agent(`/api/v1/projects/shop/browser-keys/${keyId}`, "DELETE");
    vi.setSystemTime(T.getTime() + 59_000);
    expect((await send(event())).status).toBe(204); // still cached: at most 60 s
    vi.setSystemTime(T.getTime() + 61_000);
    const res = await send(event());
    expect(res.status).toBe(403);
    expect((await json(res)).error.code).toBe("browser_key_invalid");
  });

  it("a body over 8 KB gets 413 before parsing; bad JSON or shape gets 400; neither carries a pause", async () => {
    const big = await send(undefined, { raw: JSON.stringify(event({ message: "x".repeat(9000) })) });
    expect(big.status).toBe(413);
    expect(big.headers.get("x-vigia-pause")).toBeNull();
    const notJson = await send(undefined, { raw: "{nope" });
    expect(notJson.status).toBe(400);
    expect(notJson.headers.get("x-vigia-pause")).toBeNull();
    for (const body of [{ message: "no key" }, { key }, event({ message: "" }), event({ kind: "fatal" }), event({ frames: "x" }), [event()]]) {
      const res = await send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.headers.get("x-vigia-pause")).toBeNull();
    }
    expect(await writes()).toBe(0);
  });

  it("OPTIONS: 204 with the CORS headers for an allowed origin; 403 without CORS for any other", async () => {
    const ok = await send(undefined, { method: "OPTIONS" });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(ok.headers.get("access-control-allow-methods")).toBe("POST");
    expect(ok.headers.get("access-control-allow-headers")).toBe("content-type");
    expect(ok.headers.get("access-control-max-age")).toBe("86400");
    expect(ok.headers.get("vary")?.toLowerCase()).toContain("origin");
    for (const origin of ["https://evil.example.com", null]) {
      const res = await send(undefined, { method: "OPTIONS", origin });
      expect(res.status, String(origin)).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-methods")).toBeNull();
      expectPause(res);
    }
    // A revoked key's origins are no longer allowed (after the cache window).
    await agent(`/api/v1/projects/shop/browser-keys/${keyId}`, "DELETE");
    resetBrowserKeyCache();
    expect((await send(undefined, { method: "OPTIONS" })).status).toBe(403);
  });

  it("the 21st event in a minute gets 429 with x-vigia-pause >= Retry-After (Review Focus #1)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    for (let i = 0; i < BROWSER_RATE_LIMIT_PER_MINUTE; i++) expect((await send(event())).status).toBe(204);
    const res = await send(event());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(expectPause(res)).toBe(3600);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE); // the page may read it
    expect((await json(res)).error.code).toBe("browser_rate_limited");
    const counted = await env.DB.prepare("SELECT SUM(browser) AS n FROM rate_limits WHERE project_id = ?").bind(projectId).first<{ n: number }>();
    expect(counted!.n).toBe(BROWSER_RATE_LIMIT_PER_MINUTE);
  });

  it("past the browser day budget every later beacon is refused without a D1 write (Review Focus #2)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count, browser) VALUES (?, 'day:2026-10-20', ?, ?)")
      .bind(projectId, BROWSER_DAILY_BUDGET, BROWSER_DAILY_BUDGET)
      .run();
    const first = await send(event());
    expect(first.status).toBe(429);
    expect((await json(first)).error.code).toBe("browser_daily_budget_exceeded");
    expect(expectPause(first)).toBe(SECONDS_TO_MIDNIGHT); // Retry-After is larger than 3600
    const m = meteredDb();
    for (let i = 0; i < 3; i++) {
      const res = await send(event(), { db: m.db });
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe(String(SECONDS_TO_MIDNIGHT));
      expect(expectPause(res)).toBe(SECONDS_TO_MIDNIGHT);
    }
    expect(m.rowsWritten()).toBe(0);
    expect(m.statements()).toBe(0); // key, project and refusal all answered from per-isolate memory
  });

  it("an accepted event stays within the D1 per-invocation budget", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T);
    resetBrowserKeyCache();
    const m = meteredDb();
    expect((await send(event({ frames: [frame()] }), { db: m.db })).status).toBe(204);
    const cold = m.statements();
    expect(cold).toBeLessThan(50);
    expect((await send(event({ frames: [frame()] }), { db: m.db })).status).toBe(204);
    expect(m.statements() - cold).toBeLessThan(cold); // the key and project lookups are cached
  });

  it("delivers alerts through notify via waitUntil, like /api/v1/events", async () => {
    await agent("/api/v1/webhooks", "POST", { url: "https://receiver.invalid/" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 400 }));
    const res = await send(event({ message: "wired browser failure" }));
    expect(res.status).toBe(204);
    expect(res.waited).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://receiver.invalid/");
    const rows = (await env.DB.prepare("SELECT type FROM webhook_deliveries").all<any>()).results;
    expect(rows).toEqual([{ type: "issue.new" }]);
  });

  it("regression: an event relayed through /api/v1/events still stores no stack and no kind/via", async () => {
    const tok = (await json(await agent("/api/v1/projects/shop/tokens", "POST", { label: "relay" }))).token as string;
    const r = await api("/api/v1/events", {
      method: "POST",
      token: tok,
      body: {
        service: "web",
        component: "client-error",
        type: "error",
        message: "relayed",
        stack: "Error: relayed\n    at x (https://shop.example.com/a.js:1:1)",
        metadata: { origin: "client-error", path: "/x", kind: "error", via: "browser-key" },
      },
    });
    expect(r.status).toBe(202);
    const row = await lastEvent();
    expect(row.stack).toBeNull();
    expect(JSON.parse(row.metadata)).toEqual({ origin: "client-error", path: "/x" });
  });
});
