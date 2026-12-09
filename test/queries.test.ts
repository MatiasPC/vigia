import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const json = async (r: Response) => (await r.json()) as any;
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

async function mkProject(slug = "shop"): Promise<string> {
  const b = await json(await agent("/api/v1/projects", "POST", { slug, name: slug }));
  return b.ingest_token.token;
}
const seed = async (tok: string, events: unknown[]) => {
  const r = await api("/api/v1/events", { method: "POST", token: tok, body: events });
  expect(r.status).toBe(202);
  return json(r);
};
const base = { service: "bot", component: "whatsapp-send", type: "error", message: "boom" };

describe("event queries", () => {
  let tok: string;
  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
  });

  it("filters events by service/component/severity/ref and paginates", async () => {
    await seed(tok, [
      { ...base, message: "one", ref: "a1b2c3d4", occurred_at: ago(3) },
      { ...base, message: "two", severity: "critical", occurred_at: ago(2) },
      { service: "web", component: "home", type: "log", message: "three", occurred_at: ago(1) },
    ]);
    const p1 = await json(await agent("/api/v1/events?project=shop&limit=2"));
    expect(p1.events.map((e: any) => e.message)).toEqual(["three", "two"]);
    expect(p1.next_cursor).toEqual(expect.any(String));
    const p2 = await json(await agent(`/api/v1/events?project=shop&limit=2&cursor=${p1.next_cursor}`));
    expect(p2.events.map((e: any) => e.message)).toEqual(["one"]);
    expect(p2.next_cursor).toBeNull();

    const byRef = await json(await agent("/api/v1/events?ref=a1b2c3d4"));
    expect(byRef.events).toHaveLength(1);
    expect(byRef.events[0]).toMatchObject({ message: "one", project: "shop", ref: "a1b2c3d4" });
    expect((await json(await agent("/api/v1/events?service=web&component=home"))).events).toHaveLength(1);
    expect((await json(await agent("/api/v1/events?severity=critical"))).events).toHaveLength(1);
    expect((await json(await agent("/api/v1/events?since=90m"))).events.map((e: any) => e.message)).toEqual(["three"]);
  });

  it("lists summaries with stack_head and returns the full stack by id", async () => {
    const stack = Array.from({ length: 30 }, (_, i) => `    at fn${i} (src/x.ts:${i}:1)`).join("\n");
    const { ids } = await seed(tok, [{ ...base, stack, occurred_at: ago(1) }]);
    const list = await json(await agent("/api/v1/events"));
    expect(list.events[0].stack_head.split("\n")).toHaveLength(10);
    expect(list.events[0]).not.toHaveProperty("stack");
    const one = await json(await agent(`/api/v1/events/${ids[0]}`));
    expect(one.stack.split("\n")).toHaveLength(30);
    expect(one).toMatchObject({ id: ids[0], metadata: {}, project: "shop" });
  });

  it("groups by fingerprint with trend, novelty and catalog context", async () => {
    await agent("/api/v1/projects/shop/components", "PUT", {
      components: [{ service: "bot", component: "whatsapp-send", description: "Sends WhatsApp", paths: ["lib/bot/whatsapp.ts"] }],
    });
    await seed(tok, [
      ...[31, 30].map((h) => ({ ...base, occurred_at: ago(h) })),
      ...[2, 2, 2, 2, 2].map((h) => ({ ...base, occurred_at: ago(h) })),
      { service: "api", component: "billing", type: "error", severity: "critical", message: "charge failed", occurred_at: ago(1) },
    ]);
    const g = await json(await agent("/api/v1/events/groups?project=shop&since=24h"));
    expect(g.groups[0]).toMatchObject({ severity_max: "critical", is_new: true, count_in_window: 1, documented: false, component_paths: [] });
    expect(g.groups[1]).toMatchObject({
      component_paths: ["lib/bot/whatsapp.ts"],
      component_description: "Sends WhatsApp",
      documented: true,
      count_in_window: 5,
      count_prev_window: 2,
      is_new: false,
      project: "shop",
      message: "boom",
    });
    expect(g.groups[1].sample_event_id).toEqual(expect.any(String));
    expect(g.total_in_window).toBe(6);
    expect(g.truncated).toBe(false);
    expect(g.window).toMatchObject({ hours: 24, granularity: "hour" });
  });

  it("marks truncated when more groups than limit", async () => {
    await seed(tok, ["alpha", "bravo", "charlie"].map((m) => ({ ...base, message: `${m} failed`, occurred_at: ago(1) })));
    const g = await json(await agent("/api/v1/events/groups?project=shop&limit=2"));
    expect(g.groups).toHaveLength(2);
    expect(g.truncated).toBe(true);
    expect(g.total_in_window).toBe(3);
  });

  it("returns top-N groups ordered by severity then count, with exact totals", async () => {
    // 24 words x 1-4 events = 60 events: within one minute's rate limit.
    const words = Array.from({ length: 24 }, (_, i) => `${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}word`);
    const events: unknown[] = [];
    words.forEach((w, i) => {
      for (let n = 0; n <= i % 4; n++) events.push({ ...base, message: `${w} exploded`, severity: i === 7 ? "critical" : "error", occurred_at: ago(1) });
    });
    const expectedTotal = events.length;
    await seed(tok, events.slice(0, 50));
    await seed(tok, events.slice(50));
    const g = await json(await agent("/api/v1/events/groups?project=shop&limit=5"));
    expect(g.groups).toHaveLength(5);
    expect(g.truncated).toBe(true);
    expect(g.total_in_window).toBe(expectedTotal);
    expect(g.groups[0].severity_max).toBe("critical");
    const counts = g.groups.slice(1).map((x: any) => x.count_in_window);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(counts[0]).toBe(4);
  });

  it("takes the representative row, last_seen and the sample event from within the window", async () => {
    const old = await seed(tok, [{ ...base, message: "old text 1", occurred_at: ago(30) }]);
    await seed(tok, [{ ...base, message: "old text 2", occurred_at: ago(2) }]);
    const until = ago(20);
    const g = await json(await agent(`/api/v1/events/groups?project=shop&since=48h&until=${until}`));
    expect(g.groups).toHaveLength(1);
    expect(g.groups[0].message).toBe("old text 1");
    expect(g.groups[0].count_in_window).toBe(1);
    expect(g.groups[0].last_seen <= until).toBe(true);
    expect(g.groups[0].sample_event_id).toBe(old.ids[0]);
  });

  it("normalizes service and component filters the way ingest normalizes names", async () => {
    await seed(tok, [{ ...base, service: "web", component: "render:/leads/[id]", occurred_at: ago(1) }]);
    const q = `service=WEB&component=${encodeURIComponent("render:/leads/[id]")}`;
    expect((await json(await agent(`/api/v1/events?${q}`))).events).toHaveLength(1);
    const g = await json(await agent(`/api/v1/events/groups?${q}`));
    expect(g.groups.map((x: any) => x.component)).toEqual(["render:/leads/:id"]);
  });

  it("scans event_counters via the (project_id, hour) index with and without a project", async () => {
    const plan = async (sql: string, ...args: string[]) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...args).all<{ detail: string }>()).results.map((r) => r.detail);
    const withProject = await plan("SELECT fingerprint FROM event_counters WHERE hour >= ? AND hour <= ? AND project_id = ?", "a", "b", "x");
    const noProject = await plan("SELECT fingerprint FROM event_counters WHERE hour >= ? AND hour <= ? AND project_id IN (SELECT id FROM projects)", "a", "b");
    expect(withProject.join()).toContain("event_counters_project_hour");
    expect(noProject.join()).toContain("event_counters_project_hour");
  });

  it("test-event goes through ingest and is queryable", async () => {
    const r = await agent("/api/v1/projects/shop/test-event", "POST");
    expect(r.status).toBe(201);
    const b = await json(r);
    expect(b).toMatchObject({ event_id: expect.any(String), ref: expect.any(String), fingerprint: expect.any(String) });
    const e = await json(await agent(`/api/v1/events/${b.event_id}`));
    expect(e).toMatchObject({ service: "vigia", component: "connection-test", severity: "info", environment: "test", ref: b.ref });
    expect((await json(await agent(`/api/v1/events?fingerprint=${b.fingerprint}`))).events).toHaveLength(1);
  });

  it("unknown project or event → 404 with hint; bad params → 422 with example", async () => {
    for (const path of ["/api/v1/events?project=nope", "/api/v1/events/groups?project=nope"]) {
      const r = await agent(path);
      expect(r.status).toBe(404);
      expect((await json(r)).error).toMatchObject({ code: "project_not_found", hint: expect.any(String) });
    }
    const ev = await agent("/api/v1/events/evt_missing");
    expect(ev.status).toBe(404);
    expect((await json(ev)).error).toMatchObject({ code: "event_not_found", hint: expect.any(String) });
    expect((await agent("/api/v1/projects/nope/test-event", "POST")).status).toBe(404);

    for (const q of ["limit=abc", "limit=0", "limit=500", "severity=fatal", "cursor=%%%", "since=yesterday"]) {
      const r = await agent(`/api/v1/events?${q}`);
      expect(r.status, q).toBe(422);
      expect((await json(r)).error.code).toBe("invalid_field");
    }
    expect((await agent("/api/v1/events/groups?limit=101")).status).toBe(422);
    expect((await api("/api/v1/events")).status).toBe(401);
  });
});
