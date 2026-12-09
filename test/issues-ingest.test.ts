import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const json = async (r: Response) => (await r.json()) as any;
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

async function mkProject(slug = "adp"): Promise<string> {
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
    const r = await agent("/api/v1/projects/adp/test-event", "POST");
    expect(r.status).toBeLessThan(300);
    const rows = await issues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ service: "vigia", component: "connection-test" });
  });
});
