import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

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
const base = { service: "bot", component: "whatsapp-send", type: "error", message: "boom" };
const sql = (q: string, ...args: unknown[]) => env.DB.prepare(q).bind(...args).run();
const list = async (qs = "") => json(await agent(`/api/v1/issues${qs}`));

describe("GET /api/v1/issues", () => {
  let tok: string;
  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
  });

  it("lists open issues by default, newest first, with window counts", async () => {
    await seed(tok, [
      { ...base, message: "a", occurred_at: ago(30) },
      { ...base, message: "a", occurred_at: ago(1) },
      { ...base, message: "b", occurred_at: ago(2) },
      { ...base, message: "c", occurred_at: ago(3) },
    ]);
    await sql("UPDATE issues SET status = 'resolved' WHERE title = 'c'");
    const r = await list("?since=48h");
    expect(Object.keys(r)[0]).toBe("notice");
    expect(r.issues.map((i: any) => i.title)).toEqual(["a", "b"]);
    expect(r.issues[0]).toMatchObject({ project: "adp", status: "open", count_in_window: 2, count_prev_window: 0, event_count: 2, source: "server" });
    const a24 = await list("?since=24h");
    expect(a24.issues[0]).toMatchObject({ title: "a", count_in_window: 1, count_prev_window: 1 });
    expect((await list("?since=48h&status=all")).issues).toHaveLength(3);
    expect((await list("?since=48h&status=resolved")).issues.map((i: any) => i.title)).toEqual(["c"]);
  });

  it("flags new and regressed issues in the window", async () => {
    await seed(tok, [
      { ...base, message: "fresh", occurred_at: ago(1) },
      { ...base, message: "old", occurred_at: ago(1) },
    ]);
    await sql("UPDATE issues SET created_at = ?, regressed_at = ? WHERE title = 'old'", ago(72), ago(1));
    const r = await list("?since=24h");
    const by = (t: string) => r.issues.find((i: any) => i.title === t);
    expect(by("fresh")).toMatchObject({ is_new: true, is_regression: false });
    expect(by("old")).toMatchObject({ is_new: false, is_regression: true });
  });

  it("filters by project, service, component, environment and sorts by count", async () => {
    const tok2 = await mkProject("other");
    await seed(tok, [
      { ...base, message: "x", environment: "production", occurred_at: ago(3) },
      { ...base, message: "y", service: "web", component: "home", occurred_at: ago(2) },
      { ...base, message: "y", service: "web", component: "home", occurred_at: ago(2) },
      { ...base, message: "y", service: "web", component: "home", occurred_at: ago(2) },
    ]);
    await seed(tok2, [{ ...base, message: "z", occurred_at: ago(1) }]);
    expect((await list()).issues).toHaveLength(3);
    expect((await list("?project=other")).issues.map((i: any) => i.title)).toEqual(["z"]);
    expect((await list("?project=adp&service=web&component=home")).issues.map((i: any) => i.title)).toEqual(["y"]);
    expect((await list("?environment=production")).issues.map((i: any) => i.title)).toEqual(["x"]);
    expect((await list("?sort=count")).issues.map((i: any) => i.title)).toEqual(["y", "z", "x"]);
    expect((await list("?sort=first_seen")).issues.map((i: any) => i.title)).toEqual(["z", "y", "x"]);
  });

  it("shows only a live claim", async () => {
    await seed(tok, [
      { ...base, message: "live", occurred_at: ago(1) },
      { ...base, message: "dead", occurred_at: ago(2) },
    ]);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await sql("UPDATE issues SET claimed_by = 'hermes', claim_expires_at = ? WHERE title = 'live'", future);
    await sql("UPDATE issues SET claimed_by = 'hermes', claim_expires_at = ? WHERE title = 'dead'", ago(1));
    const r = await list();
    expect(r.issues.find((i: any) => i.title === "live").claim).toEqual({ agent: "hermes", expires_at: future });
    expect(r.issues.find((i: any) => i.title === "dead").claim).toBeNull();
  });

  it("reports total and truncated", async () => {
    await seed(tok, ["a", "b", "c"].map((m, i) => ({ ...base, message: m, occurred_at: ago(i + 1) })));
    const r = await list("?limit=2");
    expect(r).toMatchObject({ total: 3, truncated: true });
    expect(r.issues).toHaveLength(2);
    expect(await list("?limit=3")).toMatchObject({ total: 3, truncated: false });
  });

  it("accepts the read token and validates params", async () => {
    expect((await api("/api/v1/issues", { token: READ_TOKEN })).status).toBe(200);
    const bad = await api("/api/v1/issues?sort=nope", { token: AGENT_TOKEN });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(await json(bad))).toContain("invalid_field");
    const nf = await agent("/api/v1/issues?project=nope");
    expect(nf.status).toBe(404);
    expect(JSON.stringify(await json(nf))).toContain("project_not_found");
  });
});
