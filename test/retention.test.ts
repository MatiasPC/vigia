import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COUNTER_RETENTION_DAYS,
  EVENT_RETENTION_DAYS,
  MAX_STORED_PER_FINGERPRINT_HOUR,
  PURGE_CHUNK_ROWS,
  PURGE_MAX_CHUNKS_PER_RUN,
  RATE_LIMIT_RETENTION_DAYS,
  STORED_BYTES_PER_PROJECT_PER_DAY,
} from "../src/config";
import type { ProjectRow } from "../src/env";
import worker from "../src/index";
import { ingestEvents } from "../src/services/ingest";
import { PURGE_STEPS, purgeChunkSql, purgeExpired } from "../src/services/retention";
import { AGENT_TOKEN, api, meteredDb, resetDb } from "./helpers";

const json = async (r: Response) => (await r.json()) as any;
const DAY = 86_400_000;
const NOW = new Date("2026-10-25T03:17:00.000Z");
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000).toISOString();

async function mkProject(slug = "adp"): Promise<ProjectRow> {
  await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug, name: slug } });
  return (await env.DB.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>())!;
}

const insertEvent = (projectId: string, id: string, occurredAt: string) =>
  env.DB.prepare(
    `INSERT INTO events (id, project_id, service, component, type, severity, message, ref, fingerprint, metadata, occurred_at, received_at)
     VALUES (?, ?, 'web', 'home', 'error', 'error', 'boom', 'r', 'f', '{}', ?, ?)`,
  ).bind(id, projectId, occurredAt, occurredAt);
const insertCounter = (projectId: string, fp: string, hour: string) =>
  env.DB.prepare(
    `INSERT INTO event_counters (fingerprint, hour, project_id, environment, service, component, type, message, severity_rank, count, first_at, last_at)
     VALUES (?, ?, ?, NULL, 'web', 'home', 'error', 'boom', 3, 1, ?, ?)`,
  ).bind(fp, hour, projectId, `${hour}:00:00.000Z`, `${hour}:00:00.000Z`);
const insertLimit = (projectId: string, minute: string) =>
  env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count) VALUES (?, ?, 1)").bind(projectId, minute);
const column = async (sql: string, ...args: string[]) =>
  (await env.DB.prepare(sql).bind(...args).all<Record<string, string>>()).results.map((r) => Object.values(r)[0]);

describe("daily purge", () => {
  let project: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    project = await mkProject();
  });
  afterEach(() => vi.restoreAllMocks());

  it(`deletes events older than ${EVENT_RETENTION_DAYS} days, counters older than ${COUNTER_RETENTION_DAYS} and rate-limit rows older than ${RATE_LIMIT_RETENTION_DAYS}`, async () => {
    expect([EVENT_RETENTION_DAYS, COUNTER_RETENTION_DAYS, RATE_LIMIT_RETENTION_DAYS]).toEqual([14, 90, 2]);
    const p = project.id;
    await env.DB.batch([
      insertEvent(p, "evt_old", ago(15)),
      insertEvent(p, "evt_edge", ago(14, 1)),
      insertEvent(p, "evt_kept", ago(13)),
      insertCounter(p, "old", ago(91).slice(0, 13)),
      insertCounter(p, "kept", ago(89).slice(0, 13)),
      ...["2026-10-22T10:00", "day:2026-10-22", "day:2026-10-22:over", "day:2026-10-22:browser-over"].map((m) => insertLimit(p, m)),
      ...["2026-10-23T05:00", "day:2026-10-24", "day:2026-10-24:over", "2026-10-25T03:16", "day:2026-10-25"].map((m) => insertLimit(p, m)),
    ]);
    const result = await purgeExpired(env.DB, NOW);
    expect(result).toEqual([
      { table: "events", deleted: 2, done: true },
      { table: "event_counters", deleted: 1, done: true },
      { table: "rate_limits", deleted: 4, done: true },
    ]);
    expect(await column("SELECT id FROM events")).toEqual(["evt_kept"]);
    expect(await column("SELECT fingerprint FROM event_counters")).toEqual(["kept"]);
    expect(await column("SELECT minute FROM rate_limits ORDER BY minute")).toEqual([
      "2026-10-23T05:00",
      "2026-10-25T03:16",
      "day:2026-10-24",
      "day:2026-10-24:over",
      "day:2026-10-25",
    ]);
  });

  it("is a list of (table, time column, retention) steps", () => {
    expect(PURGE_STEPS.map((s) => [s.table, s.days])).toEqual([
      ["events", EVENT_RETENTION_DAYS],
      ["event_counters", COUNTER_RETENTION_DAYS],
      ["rate_limits", RATE_LIMIT_RETENTION_DAYS],
    ]);
  });

  it("deletes in bounded chunks; what is left is deleted on the next runs", async () => {
    await env.DB.batch(Array.from({ length: 5 }, (_, i) => insertEvent(project.id, `evt_${i}`, ago(20 + i))));
    const limits = { chunkRows: 2, maxChunks: 3 }; // one chunk per step and run
    const m = meteredDb();
    expect((await purgeExpired(m.db, NOW, PURGE_STEPS, limits))[0]).toEqual({ table: "events", deleted: 2, done: false });
    expect(m.statements()).toBe(3);
    expect((await purgeExpired(env.DB, NOW, PURGE_STEPS, limits))[0]).toEqual({ table: "events", deleted: 2, done: false });
    expect((await purgeExpired(env.DB, NOW, PURGE_STEPS, limits))[0]).toEqual({ table: "events", deleted: 1, done: true });
    expect(await column("SELECT COUNT(*) FROM events")).toEqual([0]);
  });

  it("a default run stays inside the Workers Free limits: at most 30 D1 queries of at most 1000 rows each", async () => {
    expect(PURGE_CHUNK_ROWS).toBe(1000);
    expect(PURGE_MAX_CHUNKS_PER_RUN).toBe(30);
    // 2500 expired events: three chunks for events, one (empty) for each other table.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
       INSERT INTO events (id, project_id, service, component, type, severity, message, ref, fingerprint, metadata, occurred_at, received_at)
       SELECT 'evt_' || i, ?1, 'web', 'home', 'error', 'error', 'boom', 'r', 'f', '{}', ?2, ?2 FROM n`,
    )
      .bind(project.id, ago(30))
      .run();
    const m = meteredDb();
    const result = await purgeExpired(m.db, NOW);
    expect(result[0]).toEqual({ table: "events", deleted: 2500, done: true });
    expect(m.statements()).toBe(5);
    expect(m.statements()).toBeLessThanOrEqual(PURGE_MAX_CHUNKS_PER_RUN);
  });

  it("each chunk finds expired rows through the (project_id, time) indexes, not a table scan", async () => {
    const plans: string[] = [];
    for (const step of PURGE_STEPS) {
      const rows = await env.DB.prepare(`EXPLAIN QUERY PLAN ${purgeChunkSql(step)}`).bind("2026-01-01", 10).all<{ detail: string }>();
      plans.push(rows.results.map((r) => r.detail).join(" | "));
    }
    expect(plans[0]).toContain("events_project_time");
    expect(plans[1]).toContain("event_counters_project_hour");
    expect(plans[2]).toContain("sqlite_autoindex_rate_limits_1");
    for (const plan of plans) expect(plan).not.toMatch(/SCAN (events|event_counters|rate_limits|t)\b(?! USING)/);
  });

  it("the daily cron runs the purge", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await env.DB.batch([insertEvent(project.id, "evt_old", ago(15)), insertEvent(project.id, "evt_new", ago(1))]);
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ scheduledTime: NOW, cron: "17 3 * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await column("SELECT id FROM events")).toEqual(["evt_new"]);
  });
});

describe("stored-bytes budget per project and UTC day", () => {
  const T = new Date("2026-10-20T16:09:30.000Z");
  const ok = { service: "web", component: "home", type: "error", message: "boom" };
  let project: ProjectRow;
  const storedBytes = async (day = "2026-10-20") =>
    (await env.DB.prepare("SELECT stored_bytes FROM rate_limits WHERE project_id = ? AND minute = ?").bind(project.id, `day:${day}`).first<{ stored_bytes: number }>())
      ?.stored_bytes ?? 0;
  const setStoredBytes = (bytes: number) =>
    env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count, stored_bytes) VALUES (?, 'day:2026-10-20', 0, ?)").bind(project.id, bytes).run();
  const utf8 = (s: unknown) => (typeof s === "string" ? new TextEncoder().encode(s).byteLength : 0);
  const rowBytes = async () =>
    (await env.DB.prepare("SELECT * FROM events").all<Record<string, unknown>>()).results.reduce(
      (n, row) => n + Object.values(row).reduce<number>((m, v) => m + utf8(v), 0),
      0,
    );
  const counted = async () => (await env.DB.prepare("SELECT SUM(count) n FROM event_counters").first<{ n: number }>())!.n;

  beforeEach(async () => {
    await resetDb();
    project = await mkProject();
  });

  it("adds the bytes of each stored row to the day row, and nothing for events only counted", async () => {
    expect(STORED_BYTES_PER_PROJECT_PER_DAY).toBe(4194304);
    await ingestEvents(env.DB, project, "t", [{ ...ok, message: "día ñandú 😀", stack: "Error: x\n    at y", metadata: { path: "/x" } }, { ...ok, message: "other" }], T);
    const two = await rowBytes();
    expect(two).toBeGreaterThan(0);
    expect(await storedBytes()).toBe(two);
    const r = await ingestEvents(env.DB, project, "t", Array.from({ length: MAX_STORED_PER_FINGERPRINT_HOUR + 5 }, () => ok), T);
    expect(r.stored).toBe(MAX_STORED_PER_FINGERPRINT_HOUR);
    expect(await storedBytes()).toBe(await rowBytes());
  });

  it("once the day's stored bytes reach the cap, events are counted but not stored, until 00:00 UTC", async () => {
    await setStoredBytes(STORED_BYTES_PER_PROJECT_PER_DAY - 1);
    expect((await ingestEvents(env.DB, project, "t", { ...ok, message: "last one in" }, T)).stored).toBe(1);
    expect(await storedBytes()).toBeGreaterThanOrEqual(STORED_BYTES_PER_PROJECT_PER_DAY);
    const before = await counted();
    const r = await ingestEvents(env.DB, project, "t", [{ ...ok, message: "over a" }, { ...ok, message: "over b" }], T);
    expect(r).toMatchObject({ accepted: 2, stored: 0, ids: [null, null] });
    expect(await counted()).toBe(before + 2);
    expect(await column("SELECT message FROM events")).toEqual(["last one in"]);
    const nextDay = new Date("2026-10-21T00:00:30.000Z");
    expect((await ingestEvents(env.DB, project, "t", { ...ok, message: "a new day" }, nextDay)).stored).toBe(1);
  });

  it("the test event says when the storage budget kept it out", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count, stored_bytes) VALUES (?, ?, 0, ?)")
      .bind(project.id, `day:${today}`, STORED_BYTES_PER_PROJECT_PER_DAY)
      .run();
    const r = await api(`/api/v1/projects/${project.slug}/test-event`, { method: "POST", token: AGENT_TOKEN });
    expect(r.status).toBe(429);
    const e = (await json(r)).error;
    expect(e.code).toBe("test_event_not_stored");
    expect(e.message).toContain("stored-bytes budget");
  });
});
