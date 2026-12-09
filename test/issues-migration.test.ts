import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "./helpers";

const counter = (fp: string, hour: string, message: string, rank: number, count: number) =>
  env.DB.prepare(
    `INSERT INTO event_counters (fingerprint, hour, project_id, environment, service, component, type, message, severity_rank, count, first_at, last_at)
     VALUES (?, ?, 'prj_a', 'production', 'web', 'home', 'error', ?, ?, ?, ?, ?)`,
  ).bind(fp, hour, message, rank, count, `${hour}:05:00.000Z`, `${hour}:55:00.000Z`);

const event = (id: string, fp: string, release: string | null, at: string, metadata: string) =>
  env.DB.prepare(
    `INSERT INTO events (id, project_id, service, component, type, severity, message, ref, fingerprint, release, metadata, occurred_at, received_at)
     VALUES (?, 'prj_a', 'web', 'home', 'error', 'error', 'boom', 'r', ?, ?, ?, ?, ?)`,
  ).bind(id, fp, release, metadata, at, at);

describe("issues migration", () => {
  beforeEach(resetDb);

  it("backfills one open issue per counted fingerprint", async () => {
    await env.DB.batch([
      counter("fa", "2026-10-01T08", "old", 3, 2),
      counter("fa", "2026-10-01T09", "old", 4, 3),
      counter("fa", "2026-10-01T10", "latest", 3, 4),
      counter("fb", "2026-10-02T08", "other", 2, 1),
      event("evt_1", "fa", "r1", "2026-10-01T08:10:00.000Z", "{}"),
      event("evt_2", "fa", "r2", "2026-10-01T10:10:00.000Z", '{"origin":"client-error"}'),
    ]);
    const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0003"))!;
    const insert = m.queries.find((q) => q.trim().startsWith("INSERT INTO issues"))!;
    await env.DB.prepare(insert).run();

    const fa = (await env.DB.prepare("SELECT * FROM issues WHERE fingerprint = 'fa'").first<any>())!;
    expect(fa.id).toMatch(/^iss_[0-9a-f]{32}$/);
    expect(fa).toMatchObject({
      status: "open",
      event_count: 9,
      severity_rank: 4,
      title: "latest",
      first_release: "r1",
      last_release: "r2",
      source: "browser",
      sample: null,
    });
    expect(fa.created_at).toBe(fa.first_seen);
    const fb = (await env.DB.prepare("SELECT * FROM issues WHERE fingerprint = 'fb'").first<any>())!;
    expect(fb).toMatchObject({ source: "server", first_release: null, last_release: null });
  });

  it("marks a counters-only fingerprint from the client-error relay as browser", async () => {
    await env.DB.batch([
      counter("fc", "2026-09-01T08", "old", 3, 2),
      env.DB.prepare("UPDATE event_counters SET component = 'client-error' WHERE fingerprint = 'fc'"),
    ]);
    const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith("0003"))!;
    await env.DB.prepare(m.queries.find((q) => q.trim().startsWith("INSERT INTO issues"))!).run();
    const fc = (await env.DB.prepare("SELECT source FROM issues WHERE fingerprint = 'fc'").first<any>())!;
    expect(fc.source).toBe("browser");
  });

  it("creates the issues table on an empty database", async () => {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM issues").first<{ n: number }>();
    expect(row!.n).toBe(0);
  });
});
