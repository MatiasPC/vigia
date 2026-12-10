import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_DAILY_BUDGET,
  DAILY_EVENT_BUDGET,
  HUB_DAILY_EVENTS_DEFAULT,
  HUB_EXCEPTIONS_PER_DAY,
  PURGE_MAX_ROWS_WRITTEN_PER_RUN,
  RATE_LIMIT_PER_MINUTE,
} from "../src/config";
import type { Bindings, ProjectRow } from "../src/env";
import { ApiError } from "../src/http/errors";
import type { PendingAlert } from "../src/services/alerts";
import { sendTestEvent } from "../src/services/events";
import { hubDailyEvents } from "../src/services/hub-budget";
import { ingestEvents } from "../src/services/ingest";
import { consumeRateLimit, dayRowKey } from "../src/services/ratelimit";
import { purgeExpired } from "../src/services/retention";
import { AGENT_TOKEN, api, meteredDb, resetDb } from "./helpers";

const ok = { service: "bot", component: "whatsapp-send", type: "error", message: "boom" };

async function mkProject(slug: string): Promise<ProjectRow> {
  await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug, name: slug } });
  return (await env.DB.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>())!;
}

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

const hubCount = async (day: string, key = "events") =>
  (await env.DB.prepare("SELECT count FROM hub_usage WHERE day = ? AND key = ?").bind(day, key).first<{ count: number }>())?.count ?? null;

// The per-isolate refusal memory outlives resetDb within this file, so each test that fills a budget uses its own day.
describe("global hub budget", () => {
  let a: ProjectRow;
  let b: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    a = await mkProject("alpha");
    b = await mkProject("beta");
  });

  it("refuses with hub_budget_exceeded once the hub's day total reaches the budget, across projects", async () => {
    const T = new Date("2026-12-01T16:09:30.000Z");
    const opts = { hubBudget: 3 };
    expect((await ingestEvents(env.DB, a, "t", [ok, { ...ok, message: "two" }], T, opts)).accepted).toBe(2);
    expect((await ingestEvents(env.DB, b, "t", ok, T, opts)).accepted).toBe(1);
    for (const p of [a, b]) {
      const e = await refusal(ingestEvents(env.DB, p, "t", ok, T, opts));
      expect(e.status).toBe(429);
      expect(e.code).toBe("hub_budget_exceeded");
      const toMidnight = 7 * 3600 + 50 * 60 + 30;
      expect(e.headers).toEqual({ "retry-after": String(toMidnight) });
      expect(e.extra).toMatchObject({ retry_after_seconds: toMidnight, hint: expect.any(String) });
      expect(e.message).toContain("00:00 UTC");
    }
  });

  it("a refused request writes nothing to hub_usage", async () => {
    const T = new Date("2026-12-02T10:00:00.000Z");
    const opts = { hubBudget: 3 };
    // 2 of 3 used: the day is not full, so refusals are never answered by the per-isolate memory; they reach D1.
    await ingestEvents(env.DB, a, "t", [ok, ok], T, opts);
    expect((await refusal(ingestEvents(env.DB, a, "t", [ok, ok], T, opts))).code).toBe("hub_budget_exceeded"); // too big for the 1 left: no claim
    const m = meteredDb();
    const chatter = { ...ok, type: "log", severity: "info" }; // an error would open an issue past the limit (a write)
    expect((await refusal(ingestEvents(m.db, b, "t", [chatter, chatter], T, opts))).code).toBe("hub_budget_exceeded");
    expect(m.statements()).toBeGreaterThan(0); // answered by D1, not the memo
    expect(m.rowsWritten()).toBe(0);
    expect(await hubCount("2026-12-02")).toBe(2);
    expect(await hubCount("2026-12-02", "over")).toBeNull(); // the budget is not spent, so no marker
  });

  it("requests accepted in the same minute add up in the hub's day row", async () => {
    const T = new Date("2026-12-02T11:00:10.000Z");
    expect((await ingestEvents(env.DB, a, "t", [ok, ok], T)).accepted).toBe(2); // inserts the row
    expect((await ingestEvents(env.DB, a, "t", [ok, ok, ok], new Date("2026-12-02T11:00:20.000Z"))).accepted).toBe(3); // DO UPDATE
    expect((await ingestEvents(env.DB, b, "t", ok, new Date("2026-12-02T11:00:30.000Z"))).accepted).toBe(1);
    expect(await hubCount("2026-12-02")).toBe(6);
  });

  it("a batch too big for what is left is refused, but a smaller one still fits (no write either way)", async () => {
    const T = new Date("2026-12-04T10:00:00.000Z");
    const opts = { hubBudget: 5 };
    await ingestEvents(env.DB, a, "t", [ok, ok, ok], T, opts);
    expect((await refusal(ingestEvents(env.DB, b, "t", [ok, ok, ok], T, opts))).code).toBe("hub_budget_exceeded");
    expect(await hubCount("2026-12-04")).toBe(3);
    expect((await ingestEvents(env.DB, b, "t", [ok, ok], T, opts)).accepted).toBe(2);
    expect(await hubCount("2026-12-04")).toBe(5);
  });

  it("emits one hub_budget alert per day", async () => {
    const T = new Date("2026-12-03T10:00:00.000Z");
    const onAlerts = vi.fn<(a: PendingAlert[]) => void>();
    const opts = { hubBudget: 3, onAlerts };
    await ingestEvents(env.DB, a, "t", [ok, ok, ok], T, opts);
    expect(onAlerts.mock.calls.flat(2).filter((x) => x.kind === "hub_budget")).toEqual([]); // the accepted batch only reports its issue
    onAlerts.mockClear();
    for (const p of [a, b]) expect((await refusal(ingestEvents(env.DB, p, "t", ok, T, opts))).code).toBe("hub_budget_exceeded");
    const budgetAlerts = onAlerts.mock.calls.filter((c) => c[0]!.some((x) => x.kind === "hub_budget"));
    expect(budgetAlerts).toEqual([[[{ kind: "hub_budget", day: "2026-12-03", budget: 3 }]]]);
  });

  it("firstOverBudget is true only for the refusal that claims the day's over marker", async () => {
    const T = new Date("2026-12-05T10:00:00.000Z");
    expect(await consumeRateLimit(env.DB, a.id, 2, T, 0, 2)).toEqual({ ok: true });
    // Not full yet (1 left): a batch of 2 is refused from D1 each time, but only the first claims the marker.
    expect(await consumeRateLimit(env.DB, b.id, 3, T, 0, 2)).toMatchObject({ ok: false, limit: "hub_day", firstOverBudget: true });
    expect(await consumeRateLimit(env.DB, b.id, 3, T, 0, 2)).toMatchObject({ ok: false, limit: "hub_day", firstOverBudget: false });
    expect(await consumeRateLimit(env.DB, a.id, 3, T, 0, 2)).toMatchObject({ ok: false, limit: "hub_day", firstOverBudget: false });
  });

  it("a batch larger than what remains is refused without claiming the alert; the exhausted budget claims it", async () => {
    const T = new Date("2026-12-11T10:00:00.000Z");
    const onAlerts = vi.fn<(a: PendingAlert[]) => void>();
    const opts = { hubBudget: 5, onAlerts };
    await ingestEvents(env.DB, a, "t", [ok, ok, ok], T, opts);
    onAlerts.mockClear();
    // 2 left: a batch of 4 is refused (429) but the budget is not spent, so no marker and no alert.
    expect(await consumeRateLimit(env.DB, b.id, 4, T, 0, 5)).toMatchObject({ ok: false, limit: "hub_day", firstOverBudget: false });
    expect(await hubCount("2026-12-11", "over")).toBeNull();
    expect((await refusal(ingestEvents(env.DB, b, "t", [ok, ok, ok, ok], T, opts))).code).toBe("hub_budget_exceeded");
    expect(onAlerts.mock.calls.flat(2).filter((x) => x.kind === "hub_budget")).toEqual([]);
    // A smaller request is still accepted, and fills the budget.
    expect((await ingestEvents(env.DB, b, "t", [ok, ok], T, opts)).accepted).toBe(2);
    // Now truly exhausted: the next refusal claims and alerts, once.
    expect((await refusal(ingestEvents(env.DB, b, "t", ok, T, opts))).code).toBe("hub_budget_exceeded");
    expect((await refusal(ingestEvents(env.DB, a, "t", ok, T, opts))).code).toBe("hub_budget_exceeded");
    expect(onAlerts.mock.calls.flat(2).filter((x) => x.kind === "hub_budget")).toEqual([{ kind: "hub_budget", day: "2026-12-11", budget: 5 }]);
  });

  it("a refused test event does not use up the day's budget alerts: the next real request raises them", async () => {
    const day = new Date().toISOString().slice(0, 10);
    // Hub: spent. (2000 is above every budget the other tests in this file leave in the per-isolate memory.)
    await env.DB.prepare("INSERT INTO hub_usage (day, key, count) VALUES (?, 'events', 2000)").bind(day).run();
    expect((await refusal(sendTestEvent(env.DB, a, { hubBudget: 2000 }))).code).toBe("hub_budget_exceeded");
    expect(await hubCount(day, "over")).toBeNull();
    const onAlerts = vi.fn<(a: PendingAlert[]) => void>();
    expect((await refusal(ingestEvents(env.DB, a, "t", ok, new Date(), { hubBudget: 2000, onAlerts }))).code).toBe("hub_budget_exceeded");
    expect(onAlerts.mock.calls.flat(2).filter((x) => x.kind === "hub_budget")).toEqual([{ kind: "hub_budget", day, budget: 2000 }]);

    // Project: its day budget spent. The test event is refused without the marker; the real request claims it and alerts.
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count) VALUES (?, ?, ?)").bind(b.id, dayRowKey(new Date()), DAILY_EVENT_BUDGET).run();
    await env.DB.prepare("DELETE FROM hub_usage").run();
    expect((await refusal(sendTestEvent(env.DB, b, { hubBudget: 3000 }))).code).toBe("daily_budget_exceeded");
    const marker = () => env.DB.prepare("SELECT count(*) AS n FROM rate_limits WHERE project_id = ? AND minute = ?").bind(b.id, `day:${day}:over`).first<{ n: number }>();
    expect((await marker())!.n).toBe(0);
    const alerts: PendingAlert[] = [];
    expect((await refusal(ingestEvents(env.DB, b, "t", ok, new Date(), { hubBudget: 3000, onAlerts: (x) => alerts.push(...x) }))).code).toBe("daily_budget_exceeded");
    expect(alerts.some((x) => x.kind === "issue" && x.touch.component === "ingest-budget")).toBe(true);
    expect((await marker())!.n).toBe(1);
  });

  it("reports hub_day before the project's own limits", async () => {
    const T = new Date("2026-12-06T10:00:00.000Z");
    expect((await consumeRateLimit(env.DB, a.id, RATE_LIMIT_PER_MINUTE, T, 0, RATE_LIMIT_PER_MINUTE)).ok).toBe(true);
    // Project a's minute is full and the hub's day too: the day (it lasts longer) is reported.
    expect(await consumeRateLimit(env.DB, a.id, 1, T, 0, RATE_LIMIT_PER_MINUTE)).toMatchObject({ ok: false, limit: "hub_day" });
  });

  it("a request the project refuses is not counted toward the hub", async () => {
    const T = new Date("2026-12-07T10:00:00.000Z");
    expect((await consumeRateLimit(env.DB, a.id, RATE_LIMIT_PER_MINUTE, T, 0, 1000)).ok).toBe(true);
    expect(await consumeRateLimit(env.DB, a.id, 1, T, 0, 1000)).toMatchObject({ ok: false, limit: "minute" });
    expect(await hubCount("2026-12-07")).toBe(RATE_LIMIT_PER_MINUTE);
    expect((await consumeRateLimit(env.DB, b.id, 1, T, 0, 1000)).ok).toBe(true);
    expect(await hubCount("2026-12-07")).toBe(RATE_LIMIT_PER_MINUTE + 1);
  });

  it("keys by UTC day", async () => {
    const opts = { hubBudget: 3 };
    const late = new Date("2026-12-09T23:59:30.000Z");
    await ingestEvents(env.DB, a, "t", [ok, ok], late, opts);
    await ingestEvents(env.DB, b, "t", ok, late, opts);
    const e = await refusal(ingestEvents(env.DB, a, "t", ok, late, opts));
    expect(e.code).toBe("hub_budget_exceeded");
    expect(e.headers).toEqual({ "retry-after": "30" });
    expect((await ingestEvents(env.DB, a, "t", ok, new Date("2026-12-10T00:00:10.000Z"), opts)).accepted).toBe(1);
    expect(await hubCount("2026-12-10")).toBe(1);
  });

  it("the test event is checked against the budget it is given", async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    // Budgets above any this file fills (the memory of a full day outlives resetDb, and "keys by UTC day" may be today).
    await env.DB.prepare("INSERT INTO hub_usage (day, key, count) VALUES (?, 'events', 1000)").bind(day).run();
    const e = await refusal(sendTestEvent(env.DB, a, { hubBudget: 1000 }));
    expect(e.code).toBe("hub_budget_exceeded");
    expect((await sendTestEvent(env.DB, a, { hubBudget: 1001 })).event_id).toMatch(/^evt_/);
    expect(await hubCount(day)).toBe(1001);
  });

  it("the route reads HUB_DAILY_EVENTS from env", () => {
    expect(HUB_DAILY_EVENTS_DEFAULT).toBe(4500); // 5000 lowered to fit the measured row cost (see below)
    expect(hubDailyEvents({ HUB_DAILY_EVENTS: "7" } as Bindings)).toBe(7);
    for (const v of ["abc", "0", "-3", "1.5", "", undefined]) {
      expect(hubDailyEvents({ HUB_DAILY_EVENTS: v } as Bindings)).toBe(HUB_DAILY_EVENTS_DEFAULT);
    }
  });

  // The measured cost behind HUB_DAILY_EVENTS_DEFAULT (src/config.ts). Raising it means redoing that math.
  const ROWS_PER_ACCEPTED_REQUEST = 13;

  it("an accepted request writes at most N rows", async () => {
    const T = new Date("2026-12-08T10:00:30.000Z");
    await ingestEvents(env.DB, a, "t", ok, T); // warms the project: issue, component, counter, day and minute rows
    const m = meteredDb();
    // The first request of the next minute: also folds the closed minute into the day row (the costlier case).
    await ingestEvents(m.db, a, "t", ok, new Date("2026-12-08T10:01:05.000Z"));
    const firstOfMinute = m.rowsWritten();
    await ingestEvents(m.db, a, "t", ok, new Date("2026-12-08T10:01:10.000Z"));
    const sameMinute = m.rowsWritten() - firstOfMinute;
    expect(firstOfMinute).toBeLessThanOrEqual(ROWS_PER_ACCEPTED_REQUEST);
    expect(sameMinute).toBeLessThanOrEqual(firstOfMinute);
  });

  it("a full day at the default budget, plus the purge, fits in 80% of D1 Free's 100000 rows written", () => {
    expect(HUB_DAILY_EVENTS_DEFAULT * ROWS_PER_ACCEPTED_REQUEST + PURGE_MAX_ROWS_WRITTEN_PER_RUN).toBeLessThanOrEqual(80_000);
    expect(HUB_DAILY_EVENTS_DEFAULT % 500).toBe(0);
  });

  it("the daily purge deletes hub_usage days that start past the 2-day cutoff (like rate_limits) and counts their writes", async () => {
    const NOW = new Date("2026-10-25T03:17:00.000Z");
    await env.DB.batch(
      ["2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"].flatMap((day) =>
        ["events", "over"].map((key) => env.DB.prepare("INSERT INTO hub_usage (day, key, count) VALUES (?, ?, 1)").bind(day, key)),
      ),
    );
    const run = await purgeExpired(env.DB, NOW);
    expect(run.hub_usage_deleted).toBe(4);
    expect(run.rows_written).toBeGreaterThanOrEqual(4);
    const days = (await env.DB.prepare("SELECT DISTINCT day FROM hub_usage ORDER BY day").all<{ day: string }>()).results.map((r) => r.day);
    expect(days).toEqual(["2026-10-24", "2026-10-25"]); // cutoff 2026-10-23T03:17Z
  });

  describe("a new server error still opens its issue past a refusal", () => {
    const err = { service: "bot", component: "whatsapp-send", type: "error", severity: "error" };
    const issues = async (p: ProjectRow) =>
      (await env.DB.prepare("SELECT title, event_count FROM issues WHERE project_id = ? AND service = 'bot' ORDER BY title").bind(p.id).all<{ title: string; event_count: number }>()).results;
    const eventRows = async (p: ProjectRow) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND service = 'bot'").bind(p.id).first<{ n: number }>())!.n;
    const spend = (p: ProjectRow, now: Date, how: "day" | "minute" | "browser_day" | "hub") => {
      const iso = now.toISOString();
      const day = iso.slice(0, 10);
      if (how === "hub") return env.DB.prepare("INSERT INTO hub_usage (day, key, count) VALUES (?, 'events', 1)").bind(day).run();
      const [minute, count, browser] =
        how === "day" ? [`day:${day}`, DAILY_EVENT_BUDGET, 0]
        : how === "browser_day" ? [`day:${day}`, 0, BROWSER_DAILY_BUDGET]
        : [`${iso.slice(0, 16)}`, RATE_LIMIT_PER_MINUTE, 0];
      return env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count, browser) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(project_id, minute) DO UPDATE SET count = ?3, browser = ?4").bind(p.id, minute, count, browser).run();
    };

    it("a refused request still opens an issue for a new server error and reports it", async () => {
      const T = new Date("2026-12-11T10:00:00.000Z");
      await spend(a, T, "day");
      const onAlerts = vi.fn<(a: PendingAlert[]) => void>();
      const e = await refusal(ingestEvents(env.DB, a, "t", { ...err, message: "fresh failure" }, T, { onAlerts }));
      expect(e.code).toBe("daily_budget_exceeded");
      expect(await issues(a)).toEqual([{ title: "fresh failure", event_count: 1 }].map((x) => expect.objectContaining(x)));
      expect(await eventRows(a)).toBe(0);
      const touches = onAlerts.mock.calls.flat(2).filter((x) => x.kind === "issue");
      expect(touches).toEqual([
        { kind: "issue", touch: expect.objectContaining({ service: "vigia", component: "ingest-budget", isNew: true }) }, // the day's budget alert
        { kind: "issue", touch: expect.objectContaining({ isNew: true, eventCount: 1, source: "server" }) },
      ]);
      expect(await hubCount("2026-12-11", "exceptions")).toBe(1);
      expect(await hubCount("2026-12-11")).toBeNull(); // no event counters
    });

    it("applies to minute and hub refusals too", async () => {
      const Tm = new Date("2026-12-12T10:00:30.000Z");
      await spend(a, Tm, "minute");
      expect((await refusal(ingestEvents(env.DB, a, "t", { ...err, message: "minute one" }, Tm))).code).toBe("rate_limited");
      expect((await issues(a)).map((i) => i.title)).toEqual(["minute one"]);

      const Th = new Date("2026-12-13T10:00:30.000Z");
      await spend(b, Th, "hub");
      const e = await refusal(ingestEvents(env.DB, b, "t", { ...err, message: "hub one" }, Th, { hubBudget: 1 }));
      expect(e.code).toBe("hub_budget_exceeded");
      expect((await issues(b)).map((i) => i.title)).toEqual(["hub one"]);
    });

    it("not for known fingerprints, warnings, or browser events", async () => {
      const T = new Date("2026-12-14T10:00:00.000Z");
      await ingestEvents(env.DB, a, "t", { ...err, message: "known" }, T);
      await spend(a, T, "day");
      const browser = { ...err, message: "from browser", metadata: { origin: "client-error" } };
      const batch = [
        { ...err, message: "known" },
        { ...err, message: "just a warning", severity: "warning" },
        browser,
      ];
      expect((await refusal(ingestEvents(env.DB, a, "t", batch, T))).code).toBe("daily_budget_exceeded");
      expect(await issues(a)).toEqual([expect.objectContaining({ title: "known", event_count: 1 })]);
      expect(await hubCount("2026-12-14", "exceptions")).toBeNull();
      // A mixed batch: only its new server error opens an issue.
      expect((await refusal(ingestEvents(env.DB, a, "t", [...batch, { ...err, message: "new one" }], T))).code).toBe("daily_budget_exceeded");
      expect((await issues(a)).map((i) => i.title)).toEqual(["known", "new one"]);
      expect(await hubCount("2026-12-14", "exceptions")).toBe(1);
    });

    it("gives no exception to a request the browser limits refused", async () => {
      const T = new Date("2026-12-15T10:00:00.000Z");
      await spend(a, T, "browser_day");
      const batch = [{ ...err, message: "server side" }, { ...err, message: "from browser", metadata: { origin: "client-error" } }];
      expect((await refusal(ingestEvents(env.DB, a, "t", batch, T))).code).toBe("browser_daily_budget_exceeded");
      expect(await issues(a)).toEqual([]);
    });

    it("stops at 200 per hub per day", async () => {
      expect(HUB_EXCEPTIONS_PER_DAY).toBe(200);
      const T = new Date("2026-12-16T10:00:00.000Z");
      await spend(a, T, "day");
      await env.DB.prepare("INSERT INTO hub_usage (day, key, count) VALUES ('2026-12-16', 'exceptions', 200)").run();
      expect((await refusal(ingestEvents(env.DB, a, "t", { ...err, message: "one too many" }, T))).code).toBe("daily_budget_exceeded");
      expect(await issues(a)).toEqual([]);
      expect(await hubCount("2026-12-16", "exceptions")).toBe(200);
      // With 199 used only one of two new errors fits.
      await env.DB.prepare("UPDATE hub_usage SET count = 199 WHERE day = '2026-12-16' AND key = 'exceptions'").run();
      await refusal(ingestEvents(env.DB, a, "t", [{ ...err, message: "first" }, { ...err, message: "second" }], T));
      expect((await issues(a)).map((i) => i.title)).toEqual(["first"]);
      expect(await hubCount("2026-12-16", "exceptions")).toBe(200);
    });

    it("runs no extra statement when nothing qualifies", async () => {
      const T = new Date("2026-12-17T10:00:00.000Z");
      await spend(a, T, "day");
      const info = [{ ...ok, severity: "info", type: "log", message: "chatter" }];
      const base = meteredDb();
      await refusal(ingestEvents(base.db, a, "t", info, T)); // memo or D1: the refusal itself
      const m = meteredDb();
      await refusal(ingestEvents(m.db, a, "t", info, T));
      const again = meteredDb();
      await refusal(ingestEvents(again.db, a, "t", [{ ...ok, severity: "warning", message: "warn" }], T));
      expect(m.statements()).toBe(again.statements());
      expect(m.statements()).toBe(0); // the project's day is remembered: the refusal needs no D1 either
      expect(m.rowsWritten()).toBe(0);
    });
  });
});
