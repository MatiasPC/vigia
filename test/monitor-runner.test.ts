import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MONITOR_PASS_MAX_FETCHES, SUBREQUESTS_PER_INVOCATION } from "../src/config";
import type { ProjectRow } from "../src/env";
import worker from "../src/index";
import { newId } from "../src/lib/tokens";
import { checkUrl, runMonitorPass } from "../src/services/monitor-runner";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

const HUB = "https://vigia.example.com";
const NOW = new Date("2026-12-09T10:20:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(NOW.getTime() + minutes * MINUTE);
const sleep = async () => {};
const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });

type Step = number | { status: number; location: string } | Error;

/**
 * A fake network: each monitored URL answers its step (or its steps in turn, the last one repeating); webhook
 * receivers under https://hooks.example.com/ answer 200 and record the payload. Any other URL fails the test.
 */
function net(routes: Record<string, Step | Step[]>) {
  const calls: string[] = [];
  const hits = new Map<string, number>();
  const deliveries: any[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url.startsWith("https://hooks.example.com/")) {
      deliveries.push(JSON.parse(init!.body as string));
      return new Response("", { status: 200 });
    }
    const route = routes[url];
    if (route === undefined) throw new Error(`unexpected fetch ${url}`);
    const list = Array.isArray(route) ? route : [route];
    const i = hits.get(url) ?? 0;
    hits.set(url, i + 1);
    const step = list[Math.min(i, list.length - 1)]!;
    if (step instanceof Error) throw step;
    if (typeof step === "number") return new Response(null, { status: step });
    return new Response(null, { status: step.status, headers: { location: step.location } });
  }) as unknown as typeof fetch;
  const types = () => deliveries.flatMap((d) => (d.type === "digest" ? d.items.map((i: any) => i.type) : [d.type]));
  const checks = () => calls.filter((u) => !u.startsWith("https://hooks.example.com/"));
  return { f, calls, checks, deliveries, types };
}

/** Three redirects, then a 503: four fetches per check. */
function redirectingFailure(base: string): Record<string, Step> {
  return {
    [base]: { status: 301, location: `${base}r1` },
    [`${base}r1`]: { status: 302, location: `${base}r2` },
    [`${base}r2`]: { status: 307, location: `${base}r3` },
    [`${base}r3`]: 503,
  };
}

let hookSeq = 0;
async function createHook(): Promise<void> {
  const r = await agent("/api/v1/webhooks", "POST", { url: `https://hooks.example.com/${hookSeq++}` });
  expect(r.status).toBe(201);
}

async function projectRow(slug: string): Promise<ProjectRow> {
  await agent("/api/v1/projects", "POST", { slug, name: slug });
  return (await env.DB.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>())!;
}

interface MonitorOpts {
  interval?: number;
  slot?: number;
  state?: "unknown" | "up" | "down";
  expect?: number | null;
}
async function addMonitor(projectId: string, name: string, url: string, o: MonitorOpts = {}): Promise<string> {
  const id = newId("mon");
  await env.DB.prepare(
    "INSERT INTO monitors (id, project_id, name, url, interval_minutes, slot, expect_status, timeout_ms, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 10000, ?, ?)",
  )
    .bind(id, projectId, name, url, o.interval ?? 1, o.slot ?? 0, o.expect ?? null, o.state ?? "up", NOW.toISOString())
    .run();
  return id;
}

const monitorRow = (id: string) => env.DB.prepare("SELECT * FROM monitors WHERE id = ?").bind(id).first<any>();
const incidents = async (id: string) =>
  (await env.DB.prepare("SELECT * FROM monitor_incidents WHERE monitor_id = ? ORDER BY down_at").bind(id).all<any>()).results;
const uptimeIssues = async () => (await env.DB.prepare("SELECT * FROM issues WHERE service = 'uptime'").all<any>()).results;
const pass = (now: Date, f: typeof fetch) => runMonitorPass(env, now, { fetch: f, hubUrl: HUB, sleep });

describe("monitor pass", () => {
  let shop: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    shop = await projectRow("shop");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("down after a failed check and a failed retry: one monitor.down, one incident, one open uptime issue", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    const n = net({ [url]: 503 });
    const report = await pass(NOW, n.f);
    expect(report).toMatchObject({ checked: 1, down: 1, up: 0, suspect: 0, backlog: 0 });
    expect(n.checks()).toEqual([url, url]);
    expect(n.types()).toEqual(["monitor.down"]);
    const issues = await uptimeIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ status: "open", component: "web-home", environment: "production", title: "web-home is down", event_count: 1 });
    expect(n.deliveries[0].monitor).toEqual({ id, name: "web-home", url, state: "down", reason: "http 503", issue_id: issues[0].id });
    expect(await incidents(id)).toEqual([expect.objectContaining({ down_at: NOW.toISOString(), up_at: null, reason: "http 503", project_id: shop.id })]);
    expect(await monitorRow(id)).toMatchObject({ state: "down", last_error: "http 503", last_change_at: NOW.toISOString(), suspect_at: null });
    // Failing again while down changes nothing and alerts nobody.
    const again = net({ [url]: 503 });
    expect(await pass(at(1), again.f)).toMatchObject({ checked: 1, down: 0 });
    expect(again.checks()).toEqual([url]);
    expect(again.deliveries).toEqual([]);
    expect(await incidents(id)).toHaveLength(1);
  });

  it("a failed check followed by a successful retry stays up, no alert", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    const n = net({ [url]: [503, 200] });
    expect(await pass(NOW, n.f)).toMatchObject({ checked: 1, down: 0, up: 0, suspect: 0 });
    expect(n.checks()).toEqual([url, url]);
    expect(n.deliveries).toEqual([]);
    expect(await monitorRow(id)).toMatchObject({ state: "up", suspect_at: null });
    expect(await incidents(id)).toEqual([]);
    expect(await uptimeIssues()).toEqual([]);
  });

  it("recovers: one monitor.up, incident closed, issue resolved by vigia-monitor", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    await pass(NOW, net({ [url]: new TypeError("connect ECONNREFUSED") }).f);
    const n = net({ [url]: 200 });
    expect(await pass(at(1), n.f)).toMatchObject({ checked: 1, down: 0, up: 1 });
    expect(n.types()).toEqual(["monitor.up"]);
    const [issue] = await uptimeIssues();
    expect(issue).toMatchObject({ status: "resolved", resolved_by: "vigia-monitor", resolved_at: at(1).toISOString() });
    expect(n.deliveries[0].monitor).toMatchObject({ state: "up", issue_id: issue.id });
    expect(await incidents(id)).toEqual([expect.objectContaining({ down_at: NOW.toISOString(), up_at: at(1).toISOString(), reason: "connection" })]);
    expect(await monitorRow(id)).toMatchObject({ state: "up", last_error: null, last_change_at: at(1).toISOString() });
  });

  it("a second outage reopens the same issue with regression_count 1", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    const all: string[] = [];
    for (const [minute, step] of [[0, 503], [1, 200], [2, 503]] as const) {
      const n = net({ [url]: step });
      await pass(at(minute), n.f);
      all.push(...n.types());
    }
    expect(all).toEqual(["monitor.down", "monitor.up", "monitor.down"]);
    const issues = await uptimeIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ status: "open", regression_count: 1, regressed_at: at(2).toISOString(), event_count: 2 });
    expect(await incidents(id)).toHaveLength(2);
  });

  it("first success from unknown does not alert", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url, { state: "unknown" });
    const n = net({ [url]: 204 });
    expect(await pass(NOW, n.f)).toMatchObject({ checked: 1, up: 0, down: 0 });
    expect(n.deliveries).toEqual([]);
    expect(await monitorRow(id)).toMatchObject({ state: "up", last_change_at: NOW.toISOString() });
  });

  it("from unknown, a failed check and a failed retry is a down transition", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url, { state: "unknown" });
    const n = net({ [url]: 500 });
    expect(await pass(NOW, n.f)).toMatchObject({ down: 1 });
    expect(n.types()).toEqual(["monitor.down"]);
    expect(await monitorRow(id)).toMatchObject({ state: "down" });
  });

  it("an up from unknown closes a leftover incident and resolves the issue without alerting", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    await pass(NOW, net({ [url]: 503 }).f);
    // A url change resets the state to unknown (services/monitors.ts) and leaves the incident open.
    await env.DB.prepare("UPDATE monitors SET state = 'unknown' WHERE id = ?").bind(id).run();
    const n = net({ [url]: 200 });
    expect(await pass(at(1), n.f)).toMatchObject({ up: 0 });
    expect(n.deliveries).toEqual([]);
    expect(await incidents(id)).toEqual([expect.objectContaining({ up_at: at(1).toISOString() })]);
    expect(await uptimeIssues()).toEqual([expect.objectContaining({ status: "resolved", resolved_by: "vigia-monitor", resolved_at: at(1).toISOString() })]);
  });

  it("an already up monitor answering again leaves a reopened issue alone", async () => {
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    await pass(NOW, net({ [url]: 503 }).f);
    await pass(at(1), net({ [url]: 200 }).f);
    // Someone reopens the issue by hand; a suspect mark makes the next success run the up batch.
    await env.DB.prepare("UPDATE issues SET status = 'open' WHERE service = 'uptime'").run();
    await env.DB.prepare("UPDATE monitors SET suspect_at = ? WHERE id = ?").bind(at(1).toISOString(), id).run();
    await pass(at(2), net({ [url]: 200 }).f);
    expect(await uptimeIssues()).toEqual([expect.objectContaining({ status: "open" })]);
    expect(await monitorRow(id)).toMatchObject({ suspect_at: null, last_change_at: at(1).toISOString() });
  });

  it("a reset to unknown during an outage does not open a second incident, and still alerts", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    await pass(NOW, net({ [url]: 503 }).f);
    // A url change or re-enable resets the state to unknown (services/monitors.ts); the incident stays open.
    await env.DB.prepare("UPDATE monitors SET state = 'unknown' WHERE id = ?").bind(id).run();
    const n = net({ [url]: 500 });
    expect(await pass(at(1), n.f)).toMatchObject({ down: 1 });
    expect(n.types()).toEqual(["monitor.down"]);
    expect(await incidents(id)).toEqual([expect.objectContaining({ down_at: NOW.toISOString(), up_at: null, reason: "http 503" })]);
    expect(await uptimeIssues()).toEqual([expect.objectContaining({ status: "open", event_count: 2, regression_count: 0 })]);
  });

  it("classifies reasons", async () => {
    const reason = async (step: Step, expectStatus: number | null = null) => {
      const r = await checkUrl("https://x.example.com/", { fetch: net({ "https://x.example.com/": step }).f, timeoutMs: 1000, expectStatus, budget: { remaining: 4 } });
      return r.ok ? `ok ${r.status}` : r.reason;
    };
    expect(await reason(new TypeError("DNS lookup failed"))).toBe("dns");
    expect(await reason(new Error("getaddrinfo ENOTFOUND x.example.com"))).toBe("dns");
    expect(await reason(new Error("TLS handshake failed: certificate has expired"))).toBe("tls");
    expect(await reason(new DOMException("The operation was aborted", "AbortError"))).toBe("timeout");
    expect(await reason(new DOMException("The operation timed out", "TimeoutError"))).toBe("timeout");
    expect(await reason(new TypeError("Network connection lost"))).toBe("connection");
    expect(await reason(530)).toBe("dns");
    expect(await reason(525)).toBe("tls");
    expect(await reason(526)).toBe("tls");
    expect(await reason(503)).toBe("http 503");
    expect(await reason(404)).toBe("http 404");
    expect(await reason(200)).toBe("ok 200");
    expect(await reason(200, 204)).toBe("http 200");
    expect(await reason(404, 404)).toBe("ok 404");
  });

  it("times out a check that does not answer within timeout_ms", async () => {
    const hang = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    expect(await checkUrl("https://x.example.com/", { fetch: hang, timeoutMs: 20, expectStatus: null, budget: { remaining: 4 } })).toEqual({ ok: false, reason: "timeout" });
  });

  it("follows at most 3 redirects and counts each against the budget", async () => {
    const base = "https://r.example.com/";
    const chain = {
      [base]: { status: 301, location: "/a" },
      [`${base}a`]: { status: 302, location: `${base}b` },
      [`${base}b`]: { status: 307, location: "c" },
      [`${base}c`]: { status: 308, location: `${base}d` },
      [`${base}d`]: 200,
    };
    let n = net(chain);
    let budget = { remaining: 10 };
    // The fourth answer is still a redirect: it is not followed and counts as the final (3xx) answer.
    expect(await checkUrl(base, { fetch: n.f, timeoutMs: 1000, expectStatus: null, budget })).toEqual({ ok: true, status: 308 });
    expect(n.calls).toEqual([base, `${base}a`, `${base}b`, `${base}c`]);
    expect(budget.remaining).toBe(6);

    n = net({ ...chain, [`${base}b`]: 503 });
    budget = { remaining: 10 };
    expect(await checkUrl(base, { fetch: n.f, timeoutMs: 1000, expectStatus: null, budget })).toEqual({ ok: false, reason: "http 503" });
    expect(budget.remaining).toBe(7);

    // A redirect is not followed past the budget.
    n = net(chain);
    budget = { remaining: 2 };
    expect(await checkUrl(base, { fetch: n.f, timeoutMs: 1000, expectStatus: null, budget })).toEqual({ ok: true, status: 302 });
    expect(n.calls).toHaveLength(2);
    expect(budget.remaining).toBe(0);
  });

  it("never exceeds 45 check fetches and leaves ≥5 for deliveries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await createHook();
    await createHook();
    let routes: Record<string, Step> = {};
    for (let i = 0; i < 20; i++) {
      const base = `https://m${i}.example.com/`;
      routes = { ...routes, ...redirectingFailure(base) };
      await addMonitor(shop.id, `m${i}`, base);
    }
    const n = net(routes);
    const report = await pass(NOW, n.f);
    expect(n.checks().length).toBeLessThanOrEqual(MONITOR_PASS_MAX_FETCHES);
    expect(n.calls.length).toBeLessThanOrEqual(SUBREQUESTS_PER_INVOCATION);
    expect(report.fetches).toBe(n.calls.length);
    expect(report).toMatchObject({ checked: 6, down: 5, suspect: 1, backlog: 14 });
    // Five monitor.down alerts to two webhooks are ten deliveries: one digest each.
    expect(n.deliveries.map((d) => d.type)).toEqual(["digest", "digest"]);
    expect(n.types()).toEqual(Array(10).fill("monitor.down"));
    expect(warn).toHaveBeenCalledWith("monitor_backlog", 14);
  });

  it("without budget for the retry, marks suspect and confirms on the next pass, first in line", async () => {
    await createHook();
    const minuteEpoch = Math.floor(NOW.getTime() / MINUTE);
    let routes: Record<string, Step> = {};
    for (let i = 0; i < 6; i++) {
      const base = `https://m${i}.example.com/`;
      routes = { ...routes, ...redirectingFailure(base) };
      await addMonitor(shop.id, `m${i}`, base, { interval: 5, slot: minuteEpoch % 5 });
    }
    const first = net(routes);
    expect(await pass(NOW, first.f)).toMatchObject({ checked: 6, down: 5, suspect: 1 });
    expect(first.types()).toEqual(Array(5).fill("monitor.down"));
    const suspect = await env.DB.prepare("SELECT * FROM monitors WHERE suspect_at IS NOT NULL").first<any>();
    expect(suspect).toMatchObject({ state: "up", suspect_at: NOW.toISOString() });

    // Next minute: the interval-5 monitors are not due, the suspect is, and goes before the due healthy ones.
    for (let i = 0; i < 3; i++) {
      routes[`https://ok${i}.example.com/`] = 200;
      await addMonitor(shop.id, `ok${i}`, `https://ok${i}.example.com/`);
    }
    const second = net(routes);
    expect(await pass(at(1), second.f)).toMatchObject({ checked: 4, down: 1, suspect: 0 });
    expect(second.checks()[0]).toBe(suspect.url);
    expect(second.checks().filter((u) => u.startsWith(suspect.url))).toHaveLength(4); // one check, no retry
    expect(second.types()).toEqual(["monitor.down"]);
    expect(second.deliveries[0].monitor.name).toBe(suspect.name);
    expect(await monitorRow(suspect.id)).toMatchObject({ state: "down", suspect_at: null });
  });

  it("a suspect that answers again is cleared without alerting", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url, { interval: 60, slot: 59 });
    await env.DB.prepare("UPDATE monitors SET suspect_at = ? WHERE id = ?").bind(NOW.toISOString(), id).run();
    const n = net({ [url]: 200 });
    expect(await pass(at(1), n.f)).toMatchObject({ checked: 1, up: 0, down: 0 });
    expect(n.deliveries).toEqual([]);
    expect(await monitorRow(id)).toMatchObject({ state: "up", suspect_at: null });
  });

  it("overlapping passes alert once", async () => {
    await createHook();
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    const a = net({ [url]: 503 });
    const b = net({ [url]: 503 });
    const reports = await Promise.all([pass(NOW, a.f), pass(NOW, b.f)]);
    expect(reports.map((r) => r.down).sort()).toEqual([0, 1]);
    expect([...a.types(), ...b.types()]).toEqual(["monitor.down"]);
    expect(await incidents(id)).toHaveLength(1);
    expect(await uptimeIssues()).toEqual([expect.objectContaining({ event_count: 1 })]);
  });

  it("runs only due monitors", async () => {
    const url = "https://shop.example.com/health";
    await addMonitor(shop.id, "web-home", url, { interval: 15, slot: 3 });
    const base = Math.floor(NOW.getTime() / MINUTE);
    const due = new Date((base - (base % 15) + 3) * MINUTE);
    const n = net({ [url]: 200 });
    expect(await pass(due, n.f)).toMatchObject({ checked: 1 });
    expect(await pass(new Date(due.getTime() + MINUTE), n.f)).toMatchObject({ checked: 0, fetches: 0, queries: 1 });
    expect(n.calls).toEqual([url]);
  });

  it("disabled monitors are not checked", async () => {
    const url = "https://shop.example.com/health";
    const id = await addMonitor(shop.id, "web-home", url);
    await env.DB.prepare("UPDATE monitors SET disabled_at = ? WHERE id = ?").bind(NOW.toISOString(), id).run();
    const n = net({});
    expect(await pass(NOW, n.f)).toMatchObject({ checked: 0 });
    expect(n.calls).toEqual([]);
  });
});

describe("monitor pass, many outages", () => {
  beforeEach(resetDb);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stores the outages with one batch per project and links each alert to its own issue", async () => {
    await createHook();
    const shop = await projectRow("shop");
    const blog = await projectRow("blog");
    const routes: Record<string, Step> = {};
    for (let i = 0; i < 6; i++) {
      const project = i % 2 === 0 ? shop : blog;
      routes[`https://m${i}.example.com/`] = 503;
      await addMonitor(project.id, `site-${i}`, `https://m${i}.example.com/`);
    }
    const n = net(routes);
    const report = await pass(NOW, n.f);
    expect(report).toMatchObject({ checked: 6, down: 6 });
    // 1 due read + 6 down batches + 1 project read + 2 storeHubEvents batches + notify (webhooks, slugs) + 1 digest log.
    expect(report.queries).toBe(1 + 6 + 1 + 2 + 2 + 1);
    const issues = new Map((await uptimeIssues()).map((i) => [i.component, i]));
    expect(issues.size).toBe(6);
    const items = n.deliveries.flatMap((d) => (d.type === "digest" ? d.items : [d]));
    expect(items).toHaveLength(6);
    for (const item of items) {
      const issue = issues.get(item.monitor.name)!;
      expect(item.monitor.issue_id).toBe(issue.id);
      expect(issue.project_id).toBe(item.project === "shop" ? shop.id : blog.id);
    }
  });
});

/** env.DB counted the way the per-invocation limit is budgeted: a batch is 1, each run/all/first/raw is 1. */
function countingDb(): { db: D1Database; queries: () => number } {
  let queries = 0;
  const target = env.DB;
  const wrap = (st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(t, p) {
        if (p === "bind") return (...v: unknown[]) => wrap(t.bind(...v));
        if (p === "run" || p === "all" || p === "first" || p === "raw") return (...a: unknown[]) => (queries++, (t[p] as (...x: unknown[]) => unknown).apply(t, a));
        const value = Reflect.get(t, p, t);
        return typeof value === "function" ? value.bind(t) : value;
      },
    });
  const db = new Proxy(target, {
    get(t, prop) {
      if (prop === "batch") return (stmts: D1PreparedStatement[]) => (queries++, t.batch(stmts));
      if (prop === "prepare") return (sql: string) => wrap(t.prepare(sql));
      const value = Reflect.get(t, prop, t);
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
  return { db, queries: () => queries };
}

describe("scheduled", () => {
  let shop: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    shop = await projectRow("shop");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runScheduled(iso: string): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    await worker.scheduled!(createScheduledController({ scheduledTime: new Date(iso), cron: "* * * * *" }), env, ctx);
    await Promise.all(pending);
  }

  it("scheduled purges only at 03:17 UTC", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 200 }));
    const url = "https://shop.example.com/health";
    const monitor = await addMonitor(shop.id, "web-home", url, { state: "unknown" });
    await env.DB.prepare(
      `INSERT INTO events (id, project_id, service, component, type, severity, message, ref, fingerprint, metadata, occurred_at, received_at)
       VALUES ('evt_old', ?, 'web', 'home', 'error', 'error', 'boom', 'r', 'f', '{}', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
    )
      .bind(shop.id)
      .run();
    const events = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first<{ n: number }>())!.n;

    await runScheduled("2026-10-25T03:18:00.000Z");
    expect(await events()).toBe(1);
    // The monitor pass runs every minute: the due monitor was checked with the global fetch.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe(url);
    expect(await monitorRow(monitor)).toMatchObject({ state: "up" });

    await runScheduled("2026-10-25T03:17:00.000Z");
    expect(await events()).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("at 03:17 the purge runs after the pass with the D1 queries it left: the invocation stays within 50", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Twenty monitors going down at once: the pass alone sends about 30 queries. Webhooks answer 200.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      new Response(null, { status: String(input instanceof Request ? input.url : input).startsWith("https://hooks.example.com/") ? 200 : 503 }),
    );
    await createHook();
    for (let i = 0; i < 20; i++) await addMonitor(shop.id, `m${i}`, `https://m${i}.example.com/`, { state: "unknown" });
    // Suspects: their failure is the confirmation, with no retry (scheduled cannot inject the retry's sleep).
    await env.DB.prepare("UPDATE monitors SET suspect_at = '2026-10-25T03:16:00.000Z'").run();
    const old = new Date("2026-10-01T00:00:00.000Z").toISOString();
    for (let i = 0; i < 3; i++) {
      await env.DB.prepare(
        `INSERT INTO events (id, project_id, service, component, type, severity, message, ref, fingerprint, metadata, occurred_at, received_at)
         VALUES (?, ?, 'web', 'home', 'error', 'error', 'boom', 'r', 'f', '{}', ?, ?)`,
      )
        .bind(`old_${i}`, shop.id, old, old)
        .run();
    }
    const { db: counting, queries } = countingDb();
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    await worker.scheduled!(createScheduledController({ scheduledTime: new Date("2026-10-25T03:17:00.000Z"), cron: "* * * * *" }), { ...env, DB: counting }, ctx);
    await Promise.all(pending);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM monitors WHERE state = 'down'").first<{ n: number }>()).toEqual({ n: 20 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE id LIKE 'old%'").first<{ n: number }>()).toEqual({ n: 0 });
    expect(warn).not.toHaveBeenCalledWith("purge_skipped", expect.anything());
    expect(queries()).toBeGreaterThan(30); // the pass alone sends 26
    expect(queries()).toBeLessThanOrEqual(50);
  });

  it("at 03:17 the purge is skipped when the pass left too few D1 queries", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      new Response(null, { status: String(input instanceof Request ? input.url : input).startsWith("https://hooks.example.com/") ? 200 : 503 }),
    );
    await createHook();
    // Twenty outages in twenty projects: one storeHubEvents batch each, so the pass sends 45 queries.
    for (let i = 0; i < 20; i++) {
      const p = await projectRow(`p${i}`);
      await addMonitor(p.id, `m${i}`, `https://m${i}.example.com/`, { state: "unknown" });
    }
    await env.DB.prepare("UPDATE monitors SET suspect_at = '2026-10-25T03:16:00.000Z'").run();
    const old = "2026-10-01T00:00:00.000Z";
    await env.DB.prepare(
      `INSERT INTO events (id, project_id, service, component, type, severity, message, ref, fingerprint, metadata, occurred_at, received_at)
       VALUES ('old_0', ?, 'web', 'home', 'error', 'error', 'boom', 'r', 'f', '{}', ?, ?)`,
    )
      .bind(shop.id, old, old)
      .run();
    const { db: counting, queries } = countingDb();
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    await worker.scheduled!(createScheduledController({ scheduledTime: new Date("2026-10-25T03:17:00.000Z"), cron: "* * * * *" }), { ...env, DB: counting }, ctx);
    await Promise.all(pending);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM monitors WHERE state = 'down'").first<{ n: number }>()).toEqual({ n: 20 });
    expect(queries()).toBe(45);
    expect(warn).toHaveBeenCalledWith("purge_skipped", JSON.stringify({ pass_queries: 45 }));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE id = 'old_0'").first<{ n: number }>()).toEqual({ n: 1 }); // tomorrow's run deletes it
  });
});
