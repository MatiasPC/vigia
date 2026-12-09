import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BROWSER_DAILY_BUDGET, DAILY_EVENT_BUDGET, HUB_DAILY_EVENTS_DEFAULT, HUB_EXCEPTIONS_PER_DAY } from "../src/config";
import { NOTICE } from "../src/lib/notice";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });

async function projectId(slug: string): Promise<string> {
  await agent("/api/v1/projects", "POST", { slug, name: slug });
  return (await env.DB.prepare("SELECT id FROM projects WHERE slug = ?").bind(slug).first<{ id: string }>())!.id;
}

describe("usage", () => {
  beforeEach(resetDb);

  it("reports hub, project, monitor and delivery counters for today", async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    const shop = await projectId("shop");
    await projectId("blog");
    const db = env.DB;
    await db.batch([
      db.prepare("INSERT INTO hub_usage (day, key, count) VALUES (?, 'events', 7), (?, 'exceptions', 2), (?, 'events', 99)").bind(day, day, yesterday),
      // Day total = the day row + today's unfolded minute rows (services/ratelimit.ts); yesterday's rows do not count.
      db
        .prepare("INSERT INTO rate_limits (project_id, minute, count, browser, stored_bytes) VALUES (?1, ?2, 5, 1, 1234), (?1, ?3, 2, 1, 0), (?1, ?4, 40, 3, 999)")
        .bind(shop, `day:${day}`, `${day}T09:15`, `day:${yesterday}`),
      db.prepare(
        `INSERT INTO monitors (id, project_id, name, url, interval_minutes, slot, timeout_ms, created_at, disabled_at) VALUES
           ('mon_a', ?1, 'a', 'https://a.example.com', 1, 0, 10000, ?2, NULL),
           ('mon_b', ?1, 'b', 'https://b.example.com', 15, 3, 10000, ?2, NULL),
           ('mon_c', ?1, 'c', 'https://c.example.com', 1, 0, 10000, ?2, ?2)`,
      ).bind(shop, now.toISOString()),
      db.prepare("INSERT INTO webhooks (id, url, secret, events, created_at) VALUES ('whk_1', 'https://hooks.example.com/1', 's', '[]', ?)").bind(now.toISOString()),
      db
        .prepare(
          `INSERT INTO webhook_deliveries (id, webhook_id, type, status, attempts, created_at) VALUES
             ('msg_1', 'whk_1', 'test', 'delivered', 1, ?1), ('msg_2', 'whk_1', 'test', 'delivered', 1, ?1),
             ('msg_3', 'whk_1', 'test', 'failed', 2, ?1), ('msg_4', 'whk_1', 'test', 'skipped', 0, ?2)`,
        )
        .bind(now.toISOString(), `${yesterday}T12:00:00.000Z`),
    ]);

    const r = await agent("/api/v1/usage");
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(Object.keys(body)[0]).toBe("notice");
    expect(body).toEqual({
      notice: NOTICE,
      day,
      hub: { events: 7, budget: HUB_DAILY_EVENTS_DEFAULT, exceptions: 2, exceptions_budget: HUB_EXCEPTIONS_PER_DAY },
      projects: [
        { slug: "blog", events: 0, budget: DAILY_EVENT_BUDGET, browser: 0, browser_budget: BROWSER_DAILY_BUDGET, stored_bytes: 0 },
        { slug: "shop", events: 7, budget: DAILY_EVENT_BUDGET, browser: 2, browser_budget: BROWSER_DAILY_BUDGET, stored_bytes: 1234 },
      ],
      monitors: { active: 2, checks_per_hour: 64, capacity_per_hour: 1200, busiest_minute_load: 2, capacity_per_minute: 20 },
      deliveries_today: { delivered: 2, failed: 1, skipped: 0 },
    });
  });

  it("read token can read usage", async () => {
    const r = await api("/api/v1/usage", { token: READ_TOKEN });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      hub: { events: 0 },
      projects: [],
      monitors: { active: 0, checks_per_hour: 0, busiest_minute_load: 0 },
      deliveries_today: { delivered: 0, failed: 0, skipped: 0 },
    });
    expect((await api("/api/v1/usage")).status).toBe(401);
  });
});
