import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";
import { isDue, minuteLoads, pickSlot } from "../src/services/monitors";

const put = (name: string, body: unknown, slug = "shop", token = AGENT_TOKEN) =>
  api(`/api/v1/projects/${slug}/monitors/${name}`, { method: "PUT", body, token });
const list = (slug = "shop", token = AGENT_TOKEN) => api(`/api/v1/projects/${slug}/monitors`, { token });

beforeEach(async () => {
  await resetDb();
  for (const slug of ["shop", "blog"]) {
    const res = await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug, name: slug } });
    expect(res.status).toBe(201);
  }
});

describe("monitors", () => {
  it("creates and updates a monitor (PUT is idempotent)", async () => {
    const a = await put("web-home", { url: "https://shop.example.com/health" });
    expect(a.status).toBe(201);
    const first = await a.json<any>();
    expect(first.created).toBe(true);
    expect(first.monitor).toMatchObject({
      name: "web-home",
      url: "https://shop.example.com/health",
      interval_minutes: 15,
      timeout_ms: 10000,
      expect_status: null,
      state: "unknown",
      recent_incidents: [],
    });
    const b = await put("web-home", { url: "https://shop.example.com/health" });
    expect(b.status).toBe(200);
    const again = await b.json<any>();
    expect(again.created).toBe(false);
    expect(again.monitor.slot).toBe(first.monitor.slot);

    const c = await put("web-home", { url: "https://shop.example.com/up", interval_minutes: 5, expect_status: 204, timeout_ms: 3000 });
    expect((await c.json<any>()).monitor).toMatchObject({ url: "https://shop.example.com/up", interval_minutes: 5, expect_status: 204, timeout_ms: 3000 });
    const { monitors } = await (await list()).json<any>();
    expect(monitors).toHaveLength(1);
  });

  it("validates name, url, interval and timeout", async () => {
    const ok = { url: "https://x.example.com" };
    expect((await put("Bad%20Name!", ok)).status).toBe(422);
    for (const body of [
      { url: "ftp://x.example.com" },
      { url: "nope" },
      {},
      { ...ok, interval_minutes: 2 },
      { ...ok, timeout_ms: 999 },
      { ...ok, timeout_ms: 30001 },
      { ...ok, expect_status: 99 },
    ]) {
      const res = await put("m1", body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect((await res.json<any>()).error.code).toBe("invalid_field");
    }
    expect((await put("m1", { ...ok, timeout_ms: 1000 })).status).toBe(201);
    expect((await put("m1", { ...ok, timeout_ms: 30000 })).status).toBe(200);
    expect((await put("m1", ok, "nope")).status).toBe(404);
    // the name is normalized like components: lowercased
    expect((await put("Web-Home", ok)).status).toBe(201);
    expect((await (await list()).json<any>()).monitors.map((m: any) => m.name)).toContain("web-home");
  });

  it("refuses credentials in the url", async () => {
    for (const url of ["https://user:pass@x.example.com/", "https://user@x.example.com/", "http://:secret@x.example.com"]) {
      const res = await put("m1", { url });
      expect(res.status, url).toBe(422);
      expect((await res.json<any>()).error.field).toBe("url");
    }
    expect((await put("m1", { url: "https://x.example.com/a@b" })).status).toBe(201);
  });

  it("resets state when the url changes or a disabled monitor returns", async () => {
    await put("m1", { url: "https://x.example.com" });
    const down = () => env.DB.prepare("UPDATE monitors SET state = 'down', suspect_at = '2026-12-01T00:00:00.000Z', last_error = 'timeout'");
    await down().run();
    await put("m1", { url: "https://x.example.com", interval_minutes: 15 });
    expect(await env.DB.prepare("SELECT state, last_error FROM monitors").first()).toEqual({ state: "down", last_error: "timeout" });
    await put("m1", { url: "https://y.example.com" });
    expect(await env.DB.prepare("SELECT state, suspect_at, last_error FROM monitors").first()).toEqual({ state: "unknown", suspect_at: null, last_error: null });
    await down().run();
    await env.DB.prepare("UPDATE monitors SET disabled_at = '2026-12-02T00:00:00.000Z'").run();
    await put("m1", { url: "https://y.example.com" });
    expect(await env.DB.prepare("SELECT state, disabled_at FROM monitors").first()).toEqual({ state: "unknown", disabled_at: null });
  });

  it("maps a lost same-name create race to 409 monitor_conflict", async () => {
    const real = env.DB.prepare.bind(env.DB);
    let raced = false;
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation((q: string) => {
      if (!raced && q.startsWith("INSERT INTO monitors")) {
        raced = true;
        throw new Error("D1_ERROR: UNIQUE constraint failed: monitors.project_id, monitors.name: SQLITE_CONSTRAINT");
      }
      return real(q);
    });
    const res = await put("m1", { url: "https://x.example.com" });
    spy.mockRestore();
    expect(res.status).toBe(409);
    expect((await res.json<any>()).error).toMatchObject({ code: "monitor_conflict" });
  });

  it("spreads slots: 15 monitors at 15 min use 15 different minutes", async () => {
    for (let i = 0; i < 15; i++) expect((await put(`m${i}`, { url: "https://x.example.com", interval_minutes: 15 })).status).toBe(201);
    const { monitors } = await (await list()).json<any>();
    expect(new Set(monitors.map((m: any) => m.slot)).size).toBe(15);
    for (const m of monitors) expect(m.slot).toBeLessThan(15);
  });

  it("refuses the monitor that would exceed 20 checks in some minute", async () => {
    for (let i = 0; i < 20; i++) expect((await put(`m${i}`, { url: "https://x.example.com", interval_minutes: 1 })).status).toBe(201);
    // another project counts too: capacity is hub-wide
    const res = await put("extra", { url: "https://x.example.com", interval_minutes: 60 }, "blog");
    expect(res.status).toBe(409);
    expect((await res.json<any>()).error).toMatchObject({
      code: "monitor_capacity",
      checks_per_hour_used: 1200,
      checks_per_hour_capacity: 1200,
    });
    expect((await put("extra2", { url: "https://x.example.com", interval_minutes: 1 })).status).toBe(409);
    // deleting one frees room
    expect((await api("/api/v1/projects/shop/monitors/m0", { method: "DELETE", token: AGENT_TOKEN })).status).toBe(200);
    expect((await put("extra", { url: "https://x.example.com", interval_minutes: 60 })).status).toBe(201);
  });

  it("a changed interval picks a new slot and is refused when full", async () => {
    for (let i = 0; i < 20; i++) await put(`m${i}`, { url: "https://x.example.com", interval_minutes: 5 });
    // 20 monitors every 5 minutes: slots 0..4 hold 4 each, so a 1-minute one fits (peak 4 + 1)
    const ok = await put("m0", { url: "https://x.example.com", interval_minutes: 1 });
    expect(ok.status).toBe(200);
    expect((await ok.json<any>()).monitor.slot).toBe(0);
  });

  it("read token can list, cannot write", async () => {
    await put("m1", { url: "https://x.example.com" });
    const res = await list("shop", READ_TOKEN);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).monitors).toHaveLength(1);
    expect((await put("m2", { url: "https://x.example.com" }, "shop", READ_TOKEN)).status).toBe(403);
    const del = await api("/api/v1/projects/shop/monitors/m1", { method: "DELETE", token: READ_TOKEN });
    expect(del.status).toBe(403);
    expect((await api("/api/v1/projects/shop/monitors")).status).toBe(401);
  });

  it("lists the last 5 incidents of a monitor", async () => {
    await put("m1", { url: "https://x.example.com" });
    const row = (await env.DB.prepare("SELECT id, project_id FROM monitors").first<any>())!;
    await env.DB.batch(
      Array.from({ length: 7 }, (_, i) =>
        env.DB
          .prepare("INSERT INTO monitor_incidents (id, monitor_id, project_id, down_at, up_at, reason) VALUES (?, ?, ?, ?, ?, 'timeout')")
          .bind(`inc_${i}`, row.id, row.project_id, `2026-12-0${i + 1}T00:00:00.000Z`, i < 6 ? `2026-12-0${i + 1}T00:05:00.000Z` : null),
      ),
    );
    const { monitors } = await (await list()).json<any>();
    const inc = monitors[0].recent_incidents;
    expect(inc).toHaveLength(5);
    expect(inc[0]).toEqual({ down_at: "2026-12-07T00:00:00.000Z", up_at: null, reason: "timeout" });
    expect(inc[4].down_at).toBe("2026-12-03T00:00:00.000Z");
  });

  it("delete removes incidents, keeps the issue", async () => {
    await put("m1", { url: "https://x.example.com" });
    const row = (await env.DB.prepare("SELECT id, project_id FROM monitors").first<any>())!;
    const now = "2026-12-01T00:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO monitor_incidents (id, monitor_id, project_id, down_at, reason) VALUES ('inc_1', ?, ?, ?, 'timeout')").bind(row.id, row.project_id, now),
      env.DB
        .prepare(
          `INSERT INTO issues (id, project_id, fingerprint, service, component, type, title, severity_rank, first_seen, last_seen, event_count, created_at, updated_at)
           VALUES ('iss_m', ?, 'fp-m', 'uptime', 'm1', 'error', 'down', 3, ?, ?, 1, ?, ?)`,
        )
        .bind(row.project_id, now, now, now, now),
    ]);
    const res = await api("/api/v1/projects/shop/monitors/m1", { method: "DELETE", token: AGENT_TOKEN });
    expect(res.status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM monitor_incidents").first<any>()).n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM monitors").first<any>()).n).toBe(0);
    expect((await env.DB.prepare("SELECT status FROM issues WHERE id = 'iss_m'").first<any>()).status).toBe("open");
    const again = await api("/api/v1/projects/shop/monitors/m1", { method: "DELETE", token: AGENT_TOKEN });
    expect(again.status).toBe(404);
    expect((await again.json<any>()).error.code).toBe("monitor_not_found");
  });

  it("migration closes old open uptime issues", async () => {
    const now = "2026-12-01T00:00:00.000Z";
    const issue = (id: string, service: string, status: string) =>
      env.DB
        .prepare(
          `INSERT INTO issues (id, project_id, fingerprint, service, component, type, title, severity_rank, status, first_seen, last_seen, event_count, created_at, updated_at)
           VALUES (?, 'prj_a', ?, ?, 'c', 'error', 't', 3, ?, ?, ?, 1, ?, ?)`,
        )
        .bind(id, id, service, status, now, now, now, now);
    await env.DB.batch([issue("iss_up", "uptime", "open"), issue("iss_ig", "uptime", "ignored"), issue("iss_web", "web", "open")]);
    const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0006"))!;
    await env.DB.prepare(m.queries.find((q) => q.trim().startsWith("UPDATE issues"))!).run();
    const rows = Object.fromEntries((await env.DB.prepare("SELECT * FROM issues").all<any>()).results.map((r) => [r.id, r]));
    expect(rows.iss_up).toMatchObject({ status: "resolved", resolved_by: "migration" });
    expect(rows.iss_up.resolved_at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(rows.iss_up.updated_at).toBe(rows.iss_up.resolved_at);
    expect(rows.iss_ig.status).toBe("ignored");
    expect(rows.iss_web.status).toBe("open");
  });
});

describe("slot helpers", () => {
  it("isDue matches the minute modulo the interval", () => {
    expect(isDue(100, 15, 10)).toBe(true);
    expect(isDue(101, 15, 10)).toBe(false);
    expect(isDue(7, 1, 0)).toBe(true);
  });

  it("pickSlot minimizes the peak load", () => {
    const loads = minuteLoads([{ interval_minutes: 1, slot: 0 }, { interval_minutes: 5, slot: 0 }]);
    expect(loads[0]).toBe(2);
    expect(loads[1]).toBe(1);
    expect(pickSlot(loads, 5)).toEqual({ slot: 1, peak: 1 });
  });
});
