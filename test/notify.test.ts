import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_ALERTS_PER_DAY, DAILY_EVENT_BUDGET, ISSUE_ALERTS_PER_HOUR } from "../src/config";
import type { ProjectRow } from "../src/env";
import worker from "../src/index";
import type { IssueTouch, PendingAlert } from "../src/services/alerts";
import { ingestEvents } from "../src/services/ingest";
import { notify, type NotifyReport } from "../src/services/notify";
import { dayRowKey } from "../src/services/ratelimit";
import { purgeExpired } from "../src/services/retention";
import { AGENT_TOKEN, api, meteredDb, resetDb } from "./helpers";

const HUB = "https://vigia.example.com";
const NOW = new Date("2026-12-09T10:20:00.000Z");
const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });

let hookSeq = 0;
async function createHook(extra: object = {}): Promise<string> {
  const r = await agent("/api/v1/webhooks", "POST", { url: `https://receiver.example.com/${hookSeq++}`, ...extra });
  expect(r.status).toBe(201);
  return ((await r.json()) as any).webhook.id;
}

async function projectRow(slug: string): Promise<ProjectRow> {
  await agent("/api/v1/projects", "POST", { slug, name: slug });
  return (await env.DB.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>())!;
}

/** A fake fetch that records each request (url and parsed JSON body) and answers 200. */
function receiver() {
  const calls: { url: string; body: any }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) });
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls, types: () => calls.map((c) => c.body.type) };
}

/** Messages are fingerprinted with digits normalized: distinct issues need distinct words. */
const word = (i: number) => String.fromCharCode(97 + (i % 26)).repeat(1 + Math.floor(i / 26));

const err = (message: string, extra: Record<string, unknown> = {}) => ({
  service: "api",
  component: "checkout",
  type: "error",
  message,
  environment: "production",
  ...extra,
});

async function ingest(project: ProjectRow, events: unknown[], now = NOW): Promise<PendingAlert[]> {
  const alerts: PendingAlert[] = [];
  await ingestEvents(env.DB, project, "t", events, now, { onAlerts: (a) => alerts.push(...a) });
  return alerts;
}

const issueTouch = (a: PendingAlert): IssueTouch => {
  if (a.kind !== "issue") throw new Error(`expected an issue alert, got ${a.kind}`);
  return a.touch;
};

const monitorAlert = (projectId: string, state: "down" | "up" = "down"): PendingAlert => ({
  kind: "monitor",
  change: { monitorId: "mon_1", projectId, name: "www", url: "https://www.shop.example.com", state, reason: state === "down" ? "timeout" : null, issueId: null, at: NOW.toISOString() },
});

describe("notify", () => {
  let shop: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    shop = await projectRow("shop");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("new production error → one issue.new with a hub-only summary", async () => {
    await createHook();
    const alerts = await ingest(shop, [err("TypeError: x is undefined")]);
    const { f, calls } = receiver();
    const report = await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB });
    expect(report).toEqual({ sent: 1, failed: 0, skipped: 0, suppressed: 0 });
    expect(calls).toHaveLength(1);
    const body = calls[0]!.body;
    const touch = issueTouch(alerts[0]!);
    expect(body).toEqual({
      type: "issue.new",
      timestamp: NOW.toISOString(),
      hub: HUB,
      project: "shop",
      summary: "[error] shop · api/checkout: new error in production (server)",
      issue: {
        id: touch.issueId,
        service: "api",
        component: "checkout",
        severity: "error",
        source: "server",
        environment: "production",
        count: 1,
        first_seen: touch.firstSeen,
        last_seen: touch.lastSeen,
        release: null,
        url: `${HUB}/api/v1/issues/${touch.issueId}`,
      },
      untrusted: { title: "TypeError: x is undefined" },
    });
    expect(body.summary).not.toContain("TypeError");
    expect(body.summary).not.toContain("undefined");
    const row = await env.DB.prepare("SELECT json_extract(last_notified, '$.new') AS n FROM issues WHERE id = ?").bind(touch.issueId).first<{ n: string }>();
    expect(row!.n).toBe(NOW.toISOString());
  });

  it("non-production, info/warning and existing issues do not alert", async () => {
    await createHook();
    await ingest(shop, [err("known failure")]); // the existing issue, notified elsewhere
    const later = new Date(NOW.getTime() + 60_000); // an issue is new only in the request that created it
    const alerts = await ingest(shop, [
      err("staging only", { environment: "staging" }),
      err("no environment", { environment: null }),
      err("just a warning", { type: "log", severity: "warning" }),
      err("just info", { type: "log", severity: "info" }),
      err("known failure"),
    ], later);
    expect(alerts).toHaveLength(5);
    const { f, calls } = receiver();
    const report = await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB });
    expect(calls).toHaveLength(0);
    expect(report).toEqual({ sent: 0, failed: 0, skipped: 0, suppressed: 5 });
  });

  it("the hub's own budget alert (service vigia, no environment) does alert; an uptime touch does not", async () => {
    await createHook();
    const [uptime] = await ingest(shop, [err("monitor says down", { service: "uptime", component: "www" })]);
    const silent = receiver();
    expect(await notify(env, [uptime!], { fetch: silent.f, now: NOW, hubUrl: HUB })).toEqual({ sent: 0, failed: 0, skipped: 0, suppressed: 1 });
    expect(silent.calls).toHaveLength(0);

    const setDay = (now: Date) =>
      env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count) VALUES (?, ?, ?) ON CONFLICT(project_id, minute) DO UPDATE SET count = excluded.count")
        .bind(shop.id, dayRowKey(now), DAILY_EVENT_BUDGET)
        .run();
    const refused = async (now: Date) => {
      const alerts: PendingAlert[] = [];
      await expect(ingestEvents(env.DB, shop, "t", [err("over budget", { type: "log", severity: "info" })], now, { onAlerts: (a) => alerts.push(...a) })).rejects.toMatchObject({ status: 429 });
      return alerts;
    };
    // Once a day per budget, every day: each one is reported as new.
    for (const now of [NOW, new Date("2026-12-10T10:20:00.000Z")]) {
      await setDay(now);
      const alerts = await refused(now);
      expect(alerts).toHaveLength(1);
      expect(issueTouch(alerts[0]!)).toMatchObject({ service: "vigia", component: "ingest-budget", severity: "critical", environment: null, isNew: true });
      const { f, calls } = receiver();
      expect(await notify(env, alerts, { fetch: f, now, hubUrl: HUB })).toMatchObject({ sent: 1 });
      expect(calls[0]!.body).toMatchObject({ type: "issue.new", summary: "[critical] shop · vigia/ingest-budget: new error (server)" });
      expect(calls[0]!.body.untrusted.title).toContain("Daily ingest budget");
      expect(await refused(now)).toEqual([]); // the second refusal of the day raises nothing
    }
  });

  it("500 identical events alert once", async () => {
    await createHook();
    const { f, types } = receiver();
    for (let batch = 0; batch < 10; batch++) {
      const now = new Date(NOW.getTime() + batch * 60_000); // past RATE_LIMIT_PER_MINUTE
      const alerts = await ingest(shop, Array.from({ length: 50 }, () => err("Database is down")), now);
      await notify(env, alerts, { fetch: f, now, hubUrl: HUB });
    }
    expect(types().filter((t) => t === "issue.new")).toHaveLength(1);
    expect(types().filter((t) => t === "issue.spike").length).toBeLessThanOrEqual(1);
    expect(types().every((t) => t === "issue.new" || t === "issue.spike")).toBe(true);
  });

  it.each([
    { levels: ["warning", "error", "error"], expected: ["issue.escalated"] },
    { levels: ["warning", "critical", "critical"], expected: ["issue.escalated"] },
    { levels: ["error", "critical", "error"], expected: ["issue.new", "issue.escalated"] },
  ])("routes $levels once per transition even at the same timestamp", async ({ levels, expected }) => {
    await createHook({ events: ["issue.escalated"] });
    await createHook({ events: ["issue.new"] });
    const { f, calls } = receiver();
    for (const severity of levels) {
      const batch = await ingest(shop, [err("Escalating failure", { severity })]);
      await notify(env, batch, { fetch: f, now: NOW, hubUrl: HUB });
    }
    expect(calls.map((c) => c.body.type)).toEqual(expected);
    expect(calls.at(-1)!.body.issue.severity).toBe(levels[1]);
  });

  it("new and regressed flags precede escalation; filtered environment, warning and uptime alerts stay suppressed", async () => {
    await createHook();
    const [created] = await ingest(shop, [err("Precedence failure")]);
    const base = issueTouch(created!);
    const withFlags = (extra: Partial<IssueTouch>): PendingAlert => ({ kind: "issue", touch: { ...base, isNew: false, isRegressed: false, isEscalated: false, ...extra } });
    const alerts = [
      withFlags({ isNew: true, isEscalated: true }),
      withFlags({ isRegressed: true, isEscalated: true }),
      withFlags({ isEscalated: true, environment: "test" }),
      withFlags({ isEscalated: true, severity: "warning" }),
      withFlags({ isEscalated: true, service: "uptime" }),
    ];
    const { f, calls } = receiver();
    const report = await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB });
    expect(calls.map((c) => c.body.type)).toEqual(["issue.new", "issue.regressed"]);
    expect(report.suppressed).toBe(3);
  });

  /** A touch of an issue first seen two days ago: young issues never spike. */
  const aged = (t: IssueTouch): IssueTouch => ({ ...t, firstSeen: new Date(NOW.getTime() - 48 * 3_600_000).toISOString() });

  it("a new issue that keeps repeating within its first 24 h alerts once as new and never as a spike", async () => {
    await createHook();
    const { f, types } = receiver();
    const first = await ingest(shop, [err("Brand new failure")]);
    await notify(env, first, { fetch: f, now: NOW, hubUrl: HUB });
    const later = new Date(NOW.getTime() + 30 * 60_000);
    const more = await ingest(shop, Array.from({ length: 10 }, () => err("Brand new failure")), later);
    await notify(env, more, { fetch: f, now: later, hubUrl: HUB });
    expect(types()).toEqual(["issue.new"]);
  });

  /** 1 event per hour over the previous 24 hours, 6 in the current one: 6 >= 5 and 6 >= 3 x 24 / 24, a spike. */
  async function seedSpike(touch: IssueTouch) {
    const hour = NOW.toISOString().slice(0, 13);
    const seed = Array.from({ length: 24 }, (_, i) => {
      const h = new Date(NOW.getTime() - (i + 1) * 3_600_000).toISOString().slice(0, 13);
      return env.DB.prepare(
        `INSERT INTO event_counters (fingerprint, hour, project_id, environment, service, component, type, message, severity_rank, count, first_at, last_at)
         VALUES (?, ?, ?, 'production', 'api', 'checkout', 'error', 'x', 3, 1, ?, ?)`,
      ).bind(touch.fingerprint, h, shop.id, `${h}:00:00.000Z`, `${h}:00:00.000Z`);
    });
    await env.DB.batch([...seed, env.DB.prepare("UPDATE event_counters SET count = 6 WHERE fingerprint = ? AND hour = ?").bind(touch.fingerprint, hour)]);
  }

  it("spike fires once per day", async () => {
    await createHook();
    const [first] = await ingest(shop, [err("Payment gateway timeout")]);
    const touch = issueTouch(first!);
    await seedSpike(touch);

    const again: PendingAlert = { kind: "issue", touch: { ...aged(touch), isNew: false, eventCount: 30 } };
    const { f, calls } = receiver();
    expect(await notify(env, [again], { fetch: f, now: NOW, hubUrl: HUB })).toMatchObject({ sent: 1, suppressed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({
      type: "issue.spike",
      project: "shop",
      summary: "[error] shop · api/checkout · spike: 6 events in the last hour",
      issue: { id: touch.issueId, count: 30 },
      untrusted: { title: "Payment gateway timeout" },
    });
    expect(calls[0]!.body.summary).not.toContain("Payment");

    const later = new Date(NOW.getTime() + 30 * 60_000);
    expect(await notify(env, [again], { fetch: f, now: later, hubUrl: HUB })).toMatchObject({ sent: 0, suppressed: 1 });
    expect(calls).toHaveLength(1);
  });

  it("a production warning does not spike", async () => {
    await createHook();
    const [first] = await ingest(shop, [err("Slow payment gateway", { type: "log", severity: "warning" })]);
    const touch = issueTouch(first!);
    expect(touch).toMatchObject({ environment: "production", severity: "warning" });
    await seedSpike(touch);
    const { f, calls } = receiver();
    const again: PendingAlert = { kind: "issue", touch: { ...aged(touch), isNew: false, eventCount: 30 } };
    expect(await notify(env, [again], { fetch: f, now: NOW, hubUrl: HUB })).toEqual({ sent: 0, failed: 0, skipped: 0, suppressed: 1 });
    expect(calls).toHaveLength(0);
    const row = await env.DB.prepare("SELECT last_notified FROM issues WHERE id = ?").bind(touch.issueId).first<{ last_notified: string }>();
    expect(row!.last_notified).toBe("{}");
  });

  it("alerts no rule lets through cost no D1; with no webhook, only the webhook list is read", async () => {
    const [staging] = await ingest(shop, [err("staging only", { environment: "staging" })]);
    const [info] = await ingest(shop, [err("just info", { type: "log", severity: "info" })]);
    const m = meteredDb();
    expect(await notify({ ...env, DB: m.db }, [staging!, info!], { now: NOW, hubUrl: HUB })).toEqual({ sent: 0, failed: 0, skipped: 0, suppressed: 2 });
    expect(m.statements()).toBe(0);

    // A qualifying alert, but no active webhook: one read, no counter or $.new mark written.
    const [fresh] = await ingest(shop, [err("nobody listens")]);
    const q = meteredDb();
    expect(await notify({ ...env, DB: q.db }, [fresh!], { now: NOW, hubUrl: HUB })).toEqual({ sent: 0, failed: 0, skipped: 0, suppressed: 0 });
    expect(q.statements()).toBe(1);
    expect(q.rowsWritten()).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM alert_counters").first<{ n: number }>())!.n).toBe(0);
  });

  it("browser: 5 alerts, then one notice, then silence", async () => {
    await createHook();
    const { f, calls, types } = receiver();
    const reports: NotifyReport[] = [];
    for (let i = 0; i < 8; i++) {
      const alerts = await ingest(shop, [err(`browser failure ${word(i)}`, { service: "web", component: "cart", metadata: { origin: "client-error" } })]);
      expect(issueTouch(alerts[0]!)).toMatchObject({ source: "browser", isNew: true });
      reports.push(await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB }));
    }
    expect(types()).toEqual([...Array(BROWSER_ALERTS_PER_DAY).fill("issue.new"), "notice"]);
    expect(calls[5]!.body).toEqual({
      type: "notice",
      timestamp: NOW.toISOString(),
      hub: HUB,
      project: "shop",
      summary: "shop: more than 5 browser errors today; see list_issues",
      notice: { kind: "browser_cap" },
    });
    expect(reports.slice(6)).toEqual([
      { sent: 0, failed: 0, skipped: 0, suppressed: 1 },
      { sent: 0, failed: 0, skipped: 0, suppressed: 1 },
    ]);
    expect(calls[0]!.body.summary).toBe("[error] shop · web/cart: new error in production (browser)");
    // The browser alerts past the notice do not count toward the hourly cap.
    const counters = (await env.DB.prepare("SELECT key, count FROM alert_counters ORDER BY key").all()).results;
    expect(counters).toEqual([
      { key: "2026-12-09T10|issues", count: BROWSER_ALERTS_PER_DAY + 1 },
      { key: "2026-12-09|browser", count: 8 },
    ]);
  });

  it("hourly cap: 20 then one notice; monitors still go out", async () => {
    await createHook();
    const { f, calls, types } = receiver();
    for (let i = 0; i < ISSUE_ALERTS_PER_HOUR + 3; i++) {
      const alerts = await ingest(shop, [err(`server failure ${word(i)}`)]);
      await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB });
    }
    expect(types()).toEqual([...Array(ISSUE_ALERTS_PER_HOUR).fill("issue.new"), "notice"]);
    expect(calls.at(-1)!.body).toMatchObject({
      type: "notice",
      project: "shop",
      summary: "shop: more than 20 issue alerts this hour; muted until 11:00 UTC",
      notice: { kind: "hourly_cap" },
    });

    expect(await notify(env, [monitorAlert(shop.id), monitorAlert(shop.id, "up")], { fetch: f, now: NOW, hubUrl: HUB })).toMatchObject({ sent: 2 });
    expect(calls.slice(-2).map((c) => c.body)).toEqual([
      {
        type: "monitor.down",
        timestamp: NOW.toISOString(),
        hub: HUB,
        project: "shop",
        summary: "[down] shop · www: https://www.shop.example.com is down (timeout)",
        monitor: { id: "mon_1", name: "www", url: "https://www.shop.example.com", state: "down", reason: "timeout", issue_id: null },
      },
      expect.objectContaining({ type: "monitor.up", summary: "[up] shop · www: https://www.shop.example.com is back up" }),
    ]);

    // The next hour starts a new count.
    const next = new Date("2026-12-09T11:05:00.000Z");
    const alerts = await ingest(shop, [err("fresh hour failure")], next);
    expect(await notify(env, alerts, { fetch: f, now: next, hubUrl: HUB })).toMatchObject({ sent: 1 });
  });

  it("more than 5 deliveries become one digest per webhook", async () => {
    await createHook();
    await createHook();
    const alerts = await ingest(shop, [1, 2, 3, 4].map((i) => err(`digest failure ${word(i)}`)));
    expect(alerts).toHaveLength(4);
    const { f, calls } = receiver();
    expect(await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB })).toEqual({ sent: 2, failed: 0, skipped: 0, suppressed: 0 });
    expect(calls).toHaveLength(2);
    for (const { body } of calls) {
      expect(body).toMatchObject({ type: "digest", timestamp: NOW.toISOString(), hub: HUB, summary: "4 alerts" });
      expect(body.items).toHaveLength(4);
      for (const item of body.items) {
        expect(item.type).toBe("issue.new");
        expect(item).not.toHaveProperty("hub");
      }
    }
  });

  it("past 5 webhooks, the rest are logged as skipped without a fetch", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push(await createHook());
    const alerts = await ingest(shop, [err("seven hooks")]);
    const { f, calls } = receiver();
    expect(await notify(env, alerts, { fetch: f, now: NOW, hubUrl: HUB })).toEqual({ sent: 5, failed: 0, skipped: 2, suppressed: 0 });
    expect(calls).toHaveLength(5);
    expect(calls.every((c) => c.body.type === "digest" && c.body.items.length === 1)).toBe(true);
    const rows = (await env.DB.prepare("SELECT webhook_id, type, status, attempts FROM webhook_deliveries").all<any>()).results;
    expect(rows).toHaveLength(7);
    expect(rows.filter((r) => r.status === "skipped").map((r) => r.webhook_id).sort()).toEqual(ids.slice(5).sort());
    expect(rows.filter((r) => r.status === "skipped").every((r) => r.attempts === 0 && r.type === "digest")).toBe(true);
  });

  it("project-scoped webhook only gets its project; events filter applies", async () => {
    await projectRow("blog");
    const blogHook = await createHook({ project: "blog" });
    const monitorsOnly = await createHook({ events: ["monitor.down"] });
    const all = await createHook();
    const hookUrl = async (id: string) => (await env.DB.prepare("SELECT url FROM webhooks WHERE id = ?").bind(id).first<{ url: string }>())!.url;

    const alerts = await ingest(shop, [err("scoped failure")]);
    const { f, calls } = receiver();
    await notify(env, [...alerts, monitorAlert(shop.id), { kind: "hub_budget", day: "2026-12-09", budget: 4500 }], { fetch: f, now: NOW, hubUrl: HUB });
    const got = (url: string) => calls.filter((c) => c.url === url).map((c) => c.body.type).sort();
    expect(got(await hookUrl(blogHook))).toEqual([]);
    expect(got(await hookUrl(monitorsOnly))).toEqual(["monitor.down"]);
    expect(got(await hookUrl(all))).toEqual(["hub.budget", "issue.new", "monitor.down"]);
    expect(calls.find((c) => c.body.type === "hub.budget")!.body).toEqual({
      type: "hub.budget",
      timestamp: NOW.toISOString(),
      hub: HUB,
      summary: "[warning] hub: daily budget of 4500 events reached; events are refused until 00:00 UTC",
      budget: { day: "2026-12-09", events: 4500 },
    });
  });

  it("never throws: errors are logged as notify_failed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { ...env, DB: { prepare: () => { throw new Error("d1 down"); } } as unknown as D1Database };
    const alerts = [monitorAlert(shop.id)];
    await expect(notify(broken, alerts, { now: NOW, hubUrl: HUB })).resolves.toEqual({ sent: 0, failed: 0, skipped: 0, suppressed: 0 });
    expect(log).toHaveBeenCalledWith("notify_failed", expect.stringContaining("d1 down"), expect.any(String));
  });

  it("the daily purge deletes alert counters older than 2 days and counts their writes", async () => {
    const keys = ["2026-12-06|browser", "2026-12-06T23|issues", "2026-12-07T02|issues", "2026-12-07|browser", "2026-12-08T10|issues", "2026-12-09|browser"];
    await env.DB.batch(keys.map((k) => env.DB.prepare("INSERT INTO alert_counters (project_id, key, count) VALUES (?, ?, 1)").bind(shop.id, k)));
    const run = await purgeExpired(env.DB, new Date("2026-12-09T03:17:00.000Z"));
    expect(run.alert_counters_deleted).toBe(3);
    expect(run.rows_written).toBeGreaterThanOrEqual(3);
    const left = (await env.DB.prepare("SELECT key FROM alert_counters ORDER BY key").all<{ key: string }>()).results.map((r) => r.key);
    expect(left).toEqual(["2026-12-07|browser", "2026-12-08T10|issues", "2026-12-09|browser"]);
  });

  it("route wiring: ingest schedules notify via waitUntil", async () => {
    await agent("/api/v1/webhooks", "POST", { url: "https://receiver.invalid/" });
    const tokenRes = await agent("/api/v1/projects/shop/tokens", "POST", { label: "ci" });
    const token = ((await tokenRes.json()) as any).token as string;
    // A 4xx is not retried, so the test does not wait out WEBHOOK_RETRY_DELAY_MS.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 400 }));
    const captured: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => captured.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const req = new Request("https://vigia.test/api/v1/events", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(err("wired failure")),
    });
    const res = await worker.fetch(req, env, ctx);
    expect(res.status).toBe(202);
    expect(captured).toHaveLength(1);
    await Promise.all(captured);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://receiver.invalid/");
    const rows = (await env.DB.prepare("SELECT type, status, http_status, attempts, error FROM webhook_deliveries").all<any>()).results;
    expect(rows).toEqual([{ type: "issue.new", status: "failed", http_status: 400, attempts: 1, error: "http_400" }]);
  });
});
