import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const json = async (r: Response) => (await r.json()) as any;
const patch = (id: string, body: unknown) => agent(`/api/v1/issues/${id}`, "PATCH", body);
const row = async (id: string) => (await env.DB.prepare("SELECT * FROM issues WHERE id = ?").bind(id).first<any>())!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mkProject(slug = "shop"): Promise<string> {
  return (await json(await agent("/api/v1/projects", "POST", { slug, name: slug }))).ingest_token.token;
}
const base = { service: "bot", component: "whatsapp-send", type: "error", message: "boom" };
const send = async (tok: string, event: Record<string, unknown> = {}) => {
  const r = await api("/api/v1/events", { method: "POST", token: tok, body: { ...base, ...event } });
  expect(r.status).toBe(202);
};
/** Seeds one issue (release v1) and returns its id. */
async function seedIssue(tok: string, release = "v1"): Promise<string> {
  await send(tok, { release });
  return (await json(await agent("/api/v1/issues?since=1h"))).issues[0].id;
}

describe("PATCH /api/v1/issues/:id", () => {
  let tok: string;
  beforeEach(async () => {
    await resetDb();
    tok = await mkProject();
  });

  it("resolve sets the fields, is reflected by get/list and leaves counts alone", async () => {
    const id = await seedIssue(tok);
    const res = await patch(id, { status: "resolved", reason: "  fixed in v2  " });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Object.keys(body)[0]).toBe("notice");
    expect(body.issue).toMatchObject({
      status: "resolved",
      resolved_by: "agent",
      resolution: "fixed in v2",
      resolved_release: "v1",
      ignored_reason: null,
      ignored_until: null,
      regression_count: 0,
      event_count: 1,
    });
    expect(body.issue.resolved_at).toBe(body.issue.updated_at);
    expect(await json(await agent(`/api/v1/issues/${id}`))).toEqual(body);
    expect((await json(await agent("/api/v1/issues?since=1h"))).issues).toHaveLength(0);
    expect((await json(await agent("/api/v1/issues?since=1h&status=resolved"))).issues.map((i: any) => i.id)).toEqual([id]);
    // same status again is fine
    expect((await patch(id, { status: "resolved" })).status).toBe(200);
    expect((await row(id)).resolution).toBeNull();
  });

  it("an event from a different release reopens a resolved issue as a regression; the same release does not", async () => {
    const id = await seedIssue(tok, "v1");
    await patch(id, { status: "resolved" });
    await sleep(5);
    await send(tok, { release: "v1" });
    expect((await row(id)).status).toBe("resolved");
    await send(tok, { release: "v2" });
    const r = await row(id);
    expect(r.status).toBe("open");
    expect(r.regression_count).toBe(1);
    expect(r.regressed_at).not.toBeNull();
  });

  it("ignore with ignore_for sets ignored_until and an event after it reopens the issue", async () => {
    const id = await seedIssue(tok);
    const body = await json(await patch(id, { status: "ignored", reason: "noise", ignore_for: "7d" }));
    expect(body.issue).toMatchObject({ status: "ignored", ignored_reason: "noise", resolved_at: null, resolved_by: null, resolution: null, resolved_release: null });
    const until = Date.parse(body.issue.ignored_until);
    expect(Math.abs(until - (Date.now() + 7 * 86_400_000))).toBeLessThan(60_000);
    // still ignored after a new event while the period runs
    await send(tok);
    expect((await row(id)).status).toBe("ignored");
    // period passed: the next event reopens
    await env.DB.prepare("UPDATE issues SET ignored_until = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
    await send(tok);
    expect((await row(id)).status).toBe("open");
  });

  it("ignore without ignore_for stays ignored after new events", async () => {
    const id = await seedIssue(tok);
    const body = await json(await patch(id, { status: "ignored" }));
    expect(body.issue.ignored_until).toBeNull();
    await send(tok);
    await send(tok, { release: "v9" });
    expect((await row(id)).status).toBe("ignored");
  });

  it("reopen clears the resolved and ignored fields", async () => {
    const id = await seedIssue(tok);
    await patch(id, { status: "resolved", reason: "x" });
    const body = await json(await patch(id, { status: "open" }));
    expect(body.issue).toMatchObject({ status: "open", resolved_at: null, resolved_by: null, resolution: null, resolved_release: null, ignored_reason: null, ignored_until: null });
    await patch(id, { status: "ignored", reason: "y", ignore_for: "1h" });
    const again = await json(await patch(id, { status: "open" }));
    expect(again.issue).toMatchObject({ status: "open", ignored_reason: null, ignored_until: null });
    expect((await json(await agent("/api/v1/issues?since=1h"))).issues).toHaveLength(1);
  });

  it("404 for an unknown id, same as GET", async () => {
    const res = await patch("iss_nope", { status: "resolved" });
    expect(res.status).toBe(404);
    expect((await json(res)).error.code).toBe("issue_not_found");
  });

  it("rejects bad input", async () => {
    const id = await seedIssue(tok);
    const bad: [unknown, string][] = [
      [{ status: "closed" }, "status"],
      [{}, "status"],
      [{ status: "resolved", ignore_for: "7d" }, "ignore_for"],
      [{ status: "open", ignore_for: "7d" }, "ignore_for"],
      [{ status: "ignored", ignore_for: "91d" }, "ignore_for"],
      [{ status: "ignored", ignore_for: "0h" }, "ignore_for"],
      [{ status: "ignored", ignore_for: "soon" }, "ignore_for"],
      [{ status: "resolved", reason: "x".repeat(301) }, "reason"],
      [{ status: "resolved", reason: "   " }, "reason"],
      [{ status: "resolved", extra: 1 }, ""],
    ];
    for (const [b, field] of bad) {
      const res = await patch(id, b);
      expect(res.status, JSON.stringify(b)).toBe(422);
      const e = (await json(res)).error;
      expect(e.code).toBe("invalid_field");
      if (field) expect(e.field).toBe(field);
    }
    const hinted = (await json(await patch(id, { status: "resolved", ignore_for: "7d" }))).error.message;
    expect(hinted).toContain("only works with status 'ignored'");
    expect((await patch(id, { status: "ignored", ignore_for: "90d" })).status).toBe(200);
    expect((await row(id)).status).toBe("ignored");
    const invalid = await api(`/api/v1/issues/${id}`, { method: "PATCH", token: AGENT_TOKEN, rawBody: "{nope", headers: { "content-type": "application/json" } });
    expect(invalid.status).toBe(400);
    expect((await json(invalid)).error.code).toBe("invalid_json");
  });

  it("the read-only token gets 403 and nothing changes; no token gets 401", async () => {
    const id = await seedIssue(tok);
    const res = await api(`/api/v1/issues/${id}`, { method: "PATCH", token: READ_TOKEN, body: { status: "resolved" } });
    expect(res.status).toBe(403);
    expect((await row(id)).status).toBe("open");
    expect((await api(`/api/v1/issues/${id}`, { method: "PATCH", body: { status: "resolved" } })).status).toBe(401);
  });
});

describe("update_issue (MCP)", () => {
  beforeEach(resetDb);

  async function connect(token: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL("https://vigia.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (url, init) => exports.default.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    return client;
  }
  const textOf = (r: { content?: unknown }) => (r.content as { text: string }[])[0]!.text;

  it("admin sessions list and use it; read-only sessions do not list it", async () => {
    const tok = await mkProject();
    const id = await seedIssue(tok);
    const admin = await connect(AGENT_TOKEN);
    const tool = (await admin.listTools()).tools.find((t) => t.name === "update_issue")!;
    expect(tool.annotations?.readOnlyHint).not.toBe(true);
    expect(tool.description).toContain("integration check");

    const res = await admin.callTool({ name: "update_issue", arguments: { id, status: "resolved", reason: "integration check" } });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(textOf(res));
    expect(Object.keys(out)[0]).toBe("notice");
    expect(out.issue).toMatchObject({ status: "resolved", resolution: "integration check", resolved_by: "agent" });
    const got = JSON.parse(textOf(await admin.callTool({ name: "get_issue", arguments: { id } })));
    expect(got).toEqual(out);

    const bad = await admin.callTool({ name: "update_issue", arguments: { id, status: "resolved", ignore_for: "7d" } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("ignore_for");
    const missing = await admin.callTool({ name: "update_issue", arguments: { id: "iss_nope", status: "open" } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("issue_not_found");

    const reader = await connect(READ_TOKEN);
    expect((await reader.listTools()).tools.map((t) => t.name)).not.toContain("update_issue");
  });
});
