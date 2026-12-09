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
const issues = async () => (await env.DB.prepare("SELECT * FROM issues ORDER BY first_seen").all<any>()).results;
const base = { service: "bot", component: "send", type: "error", message: "timeout after 30 ms" };

describe("issues from ingest", () => {
  let tok: string;
  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
  });

  it("creates an open issue on a new fingerprint", async () => {
    const at = ago(2);
    await seed(tok, [{ ...base, release: "r1", environment: "production", occurred_at: at }]);
    const rows = await issues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "open",
      title: "timeout after <n> ms",
      event_count: 1,
      severity_rank: 3,
      first_release: "r1",
      last_release: "r1",
      environment: "production",
      source: "server",
      regression_count: 0,
      first_seen: at,
      last_seen: at,
    });
    expect(rows[0].created_at).toBe(rows[0].updated_at);
  });

  it("updates counts, severity, seen times and releases", async () => {
    const t1 = ago(3);
    await seed(tok, [{ ...base, release: "r1", occurred_at: t1 }]);
    const [before] = await issues();
    const newest = ago(1);
    const oldest = ago(5);
    await seed(tok, [
      { ...base, severity: "critical", release: "r2", occurred_at: newest },
      { ...base, release: "r0", occurred_at: oldest },
    ]);
    const rows = await issues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_count: 3, severity_rank: 4, first_seen: oldest, last_seen: newest, first_release: "r0", last_release: "r2" });
    expect(rows[0].id).toBe(before.id);
  });

  it("counts every accepted event, stored or not, without shifting ids", async () => {
    const batch = [
      ...Array.from({ length: 25 }, () => ({ ...base, occurred_at: ago(2) })),
      { ...base, message: "other failure", occurred_at: ago(30) },
    ];
    const res = await seed(tok, batch);
    expect(res.ids).toHaveLength(26);
    expect(res.ids.slice(0, 25).filter((i: unknown) => i !== null)).toHaveLength(20);
    expect(res.ids[25]).not.toBeNull();
    const rows = await issues();
    const byTitle = Object.fromEntries(rows.map((r: any) => [r.title, r.event_count]));
    expect(byTitle).toEqual({ "timeout after <n> ms": 25, "other failure": 1 });
  });

  it("keeps a bounded sample of the latest event", async () => {
    const stack = Array.from({ length: 8 }, () => "x".repeat(1999)).join("\n");
    const metadata = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i + 1}`, "x".repeat(300)]));
    const res = await seed(tok, [{ ...base, stack, metadata, release: "r9" }]);
    const [row] = await issues();
    expect(new TextEncoder().encode(row.sample).length).toBeLessThanOrEqual(2048);
    const sample = JSON.parse(row.sample);
    expect(sample).toMatchObject({ last_event_id: res.ids[0], release: "r9", truncated: true });
    expect(sample.stack_head.split("\n").length).toBeLessThanOrEqual(10);
  });

  it("hub events create issues too", async () => {
    const r = await agent("/api/v1/projects/shop/test-event", "POST");
    expect(r.status).toBeLessThan(300);
    const rows = await issues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ service: "vigia", component: "connection-test" });
  });

  describe("lifecycle at ingest", () => {
    const fpOf = async () => (await issues())[0].fingerprint as string;
    const resolve = (fp: string, o: { at: string; lastRelease: string | null; lastSeen?: string }) =>
      env.DB.prepare(
        "UPDATE issues SET status='resolved', resolved_at=?, resolved_by='test', last_release=?, last_seen=COALESCE(?, last_seen) WHERE fingerprint=?",
      )
        .bind(o.at, o.lastRelease, o.lastSeen ?? null, fp)
        .run();

    it("reopens a resolved issue when it fails again", async () => {
      const started = new Date().toISOString();
      await seed(tok, [{ ...base, release: "r1", occurred_at: ago(3) }]);
      await resolve(await fpOf(), { at: ago(1), lastRelease: "r1" });
      await seed(tok, [{ ...base, release: "r2", occurred_at: new Date().toISOString() }]);
      const [row] = await issues();
      expect(row).toMatchObject({ status: "open", regression_count: 1, resolved_by: "test", event_count: 2 });
      expect(row.regressed_at >= started).toBe(true);
    });

    it("an old deploy still running does not reopen", async () => {
      await seed(tok, [{ ...base, release: "r1", occurred_at: ago(3) }]);
      await resolve(await fpOf(), { at: ago(1), lastRelease: "r1" });
      await seed(tok, [{ ...base, release: "r1", occurred_at: new Date().toISOString() }]);
      const [row] = await issues();
      expect(row).toMatchObject({ status: "resolved", event_count: 2, regression_count: 0 });
    });

    it("an event without release reopens", async () => {
      await seed(tok, [{ ...base, occurred_at: ago(3) }]);
      const fp = await fpOf();
      await resolve(fp, { at: ago(1), lastRelease: null });
      await seed(tok, [{ ...base, occurred_at: new Date().toISOString() }]);
      expect((await issues())[0]).toMatchObject({ status: "open", regression_count: 1 });

      await resolve(fp, { at: ago(1), lastRelease: "r1" });
      await seed(tok, [{ ...base, occurred_at: new Date().toISOString() }]);
      expect((await issues())[0]).toMatchObject({ status: "open", regression_count: 2 });
    });

    it("a late event from before the resolution does not reopen", async () => {
      await seed(tok, [{ ...base, release: "r1", occurred_at: ago(3) }]);
      await resolve(await fpOf(), { at: ago(1), lastRelease: "r1", lastSeen: ago(0.5) });
      await seed(tok, [{ ...base, release: "r0", occurred_at: ago(2) }]);
      const [row] = await issues();
      expect(row).toMatchObject({ status: "resolved", last_release: "r1", regression_count: 0 });
    });

    it("a late event keeps last_release while resolved, so the old deploy still does not reopen", async () => {
      await seed(tok, [{ ...base, release: "r1", occurred_at: ago(3) }]);
      await env.DB.prepare("UPDATE issues SET status='resolved', resolved_at=?, resolved_by='test'").bind(ago(1)).run();
      await seed(tok, [{ ...base, release: "r0", occurred_at: ago(2) }]);
      expect((await issues())[0]).toMatchObject({ status: "resolved", last_release: "r1", regression_count: 0 });
      await seed(tok, [{ ...base, release: "r1", occurred_at: new Date().toISOString() }]);
      expect((await issues())[0]).toMatchObject({ status: "resolved", last_release: "r1", regression_count: 0 });
    });

    it("a batch mixing a late and a new event reopens once", async () => {
      await seed(tok, [{ ...base, release: "r1", occurred_at: ago(3) }]);
      await resolve(await fpOf(), { at: ago(1), lastRelease: "r1", lastSeen: ago(0.5) });
      await seed(tok, [
        { ...base, release: "r0", occurred_at: ago(2) },
        { ...base, release: "r2", occurred_at: new Date().toISOString() },
      ]);
      expect((await issues())[0]).toMatchObject({ status: "open", regression_count: 1 });
    });

    it("ignored issues stay ignored and keep counting; expired ones reopen without regression", async () => {
      await seed(tok, [{ ...base, occurred_at: ago(3) }]);
      const fp = await fpOf();
      await env.DB.prepare("UPDATE issues SET status='ignored' WHERE fingerprint=?").bind(fp).run();
      await seed(tok, [{ ...base, occurred_at: new Date().toISOString() }]);
      expect((await issues())[0]).toMatchObject({ status: "ignored", event_count: 2 });

      await env.DB.prepare("UPDATE issues SET ignored_until=? WHERE fingerprint=?").bind(ago(1), fp).run();
      await seed(tok, [{ ...base, occurred_at: new Date().toISOString() }]);
      expect((await issues())[0]).toMatchObject({ status: "open", regression_count: 0, regressed_at: null, event_count: 3 });
    });
  });
});

describe("browser issue cap", () => {
  let tok: string;
  let projectId: string;
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
  const browserEvent = (word: string) => ({
    service: "web",
    component: "ui",
    type: "error",
    message: `bad thing ${word}`,
    metadata: { origin: "client-error" },
  });
  const dayStart = () => `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  // Seeds browser issues by SQL (the per-minute browser rate limit makes 30 real ones impractical).
  async function padBrowserIssues(count: number, createdAt: string, prefix = "pad") {
    for (let i = 0; i < count; i++) {
      await env.DB.prepare(
        `INSERT INTO issues (id, project_id, fingerprint, service, component, type, title, severity_rank, source,
           first_seen, last_seen, event_count, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'web', 'ui', 'error', 'pad', 3, 'browser', ?4, ?4, 1, ?4, ?4)`,
      )
        .bind(`iss_${prefix}${i}`, projectId, `${prefix}-fp-${i}`, createdAt)
        .run();
    }
  }
  const browserIssues = async () =>
    (await env.DB.prepare("SELECT * FROM issues WHERE source='browser' AND component != 'browser-overflow'").all<any>()).results;
  const overflowIssues = async () =>
    (await env.DB.prepare("SELECT * FROM issues WHERE component='browser-overflow'").all<any>()).results;

  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
    projectId = (await env.DB.prepare("SELECT id FROM projects").first<{ id: string }>())!.id;
  });

  it("caps new browser issues per project and day, then overflows into one issue", async () => {
    await padBrowserIssues(25, new Date().toISOString());
    await seed(tok, words.map(browserEvent));
    expect(await browserIssues()).toHaveLength(30);
    const overflow = await overflowIssues();
    expect(overflow).toHaveLength(1);
    expect(overflow[0]).toMatchObject({
      title: "Desborde de errores del navegador",
      event_count: 5,
      service: "vigia",
      source: "browser",
    });
    const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE fingerprint=?").bind(overflow[0].fingerprint).first<{ n: number }>();
    expect(stored!.n).toBe(5);
    const counted = await env.DB.prepare("SELECT SUM(count) AS n FROM event_counters WHERE fingerprint=?").bind(overflow[0].fingerprint).first<{ n: number }>();
    expect(counted!.n).toBe(5);
  });

  it("an already known browser fingerprint keeps counting past the cap", async () => {
    await seed(tok, [browserEvent("alpha")]);
    await padBrowserIssues(29, new Date().toISOString());
    await seed(tok, [browserEvent("alpha")]);
    expect(await overflowIssues()).toHaveLength(0);
    const row = (await env.DB.prepare("SELECT * FROM issues WHERE title='bad thing alpha'").first<any>())!;
    expect(row.event_count).toBe(2);
  });

  it("server events ignore the browser cap", async () => {
    await padBrowserIssues(30, new Date().toISOString());
    await seed(tok, [{ ...base, message: "brand new server problem" }]);
    const row = await env.DB.prepare("SELECT * FROM issues WHERE title='brand new server problem'").first<any>();
    expect(row).toMatchObject({ source: "server", event_count: 1 });
    expect(await overflowIssues()).toHaveLength(0);
  });

  it("yesterday's browser issues do not count", async () => {
    const yesterday = new Date(new Date(dayStart()).getTime() - 3_600_000).toISOString();
    await padBrowserIssues(30, yesterday);
    await seed(tok, [browserEvent("alpha")]);
    expect(await overflowIssues()).toHaveLength(0);
    expect(await env.DB.prepare("SELECT 1 FROM issues WHERE title='bad thing alpha'").first()).not.toBeNull();
  });
});
