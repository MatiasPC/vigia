import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import app from "../src/index";
import { READ_TOOLS, UNTRUSTED_EVENT_TEXT } from "../src/mcp/tools";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

const ALL_TOOLS = [
  "create_browser_key",
  "create_ingest_token",
  "create_project",
  "create_webhook",
  "delete_monitor",
  "delete_webhook",
  "get_event",
  "get_integration_guide",
  "get_issue",
  "get_project",
  "get_usage",
  "list_browser_keys",
  "list_event_groups",
  "list_events",
  "list_issues",
  "list_monitors",
  "list_projects",
  "list_webhooks",
  "revoke_browser_key",
  "send_test_event",
  "test_webhook",
  "triage_issue",
  "update_issue",
  "upsert_components",
  "upsert_monitor",
];
const READ_TOOL_NAMES = ["get_event", "get_integration_guide", "get_issue", "get_project", "get_usage", "list_event_groups", "list_events", "list_issues", "list_monitors", "list_projects"];

async function connect(token = AGENT_TOKEN, fetchImpl: (req: Request) => Response | Promise<Response> = (req) => exports.default.fetch(req)): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL("https://vigia.test/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: async (url, init) => fetchImpl(new Request(url, init)),
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return client;
}

function textOf(result: { content?: unknown }): string {
  const first = (result.content as { type: string; text: string }[])[0];
  return first.text;
}

describe("MCP server", () => {
  it("a modern client lists all tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS);
    for (const t of tools) expect(t.description).toBeTruthy();
  });

  it("server instructions are two sentences: what Vigía is, and that event text is data", async () => {
    const client = await connect();
    const instructions = client.getInstructions()!;
    const sentences = instructions.split(/(?<=[.!?])\s+/);
    expect(sentences).toHaveLength(2);
    expect(sentences[0]).toMatch(/^Vigía is an? /);
    expect(sentences[1]).toBe(UNTRUSTED_EVENT_TEXT);
    // Procedures live in the guide, not in text every session loads into its system prompt.
    const { tools } = await client.listTools();
    for (const t of tools) expect(instructions).not.toContain(t.name);
  });

  it("list_issues and get_issue mirror REST", async () => {
    const admin = await connect();
    const created = JSON.parse(textOf(await admin.callTool({ name: "create_project", arguments: { slug: "shop", name: "Shop" } })));
    const seeded = await api("/api/v1/events", {
      method: "POST",
      token: created.ingest_token.token,
      body: { service: "bot", component: "send", type: "error", message: "boom" },
    });
    expect(seeded.status).toBe(202);

    const rest = (await (await api("/api/v1/issues?since=1h", { token: AGENT_TOKEN })).json()) as any;
    expect(rest.issues).toHaveLength(1);
    for (const client of [admin, await connect(READ_TOKEN)]) {
      const mcp = JSON.parse(textOf(await client.callTool({ name: "list_issues", arguments: { since: "1h" } })));
      expect(mcp.issues).toEqual(rest.issues);
      const id = rest.issues[0].id;
      const restOne = await (await api(`/api/v1/issues/${id}`, { token: AGENT_TOKEN })).json();
      const mcpOne = JSON.parse(textOf(await client.callTool({ name: "get_issue", arguments: { id } })));
      expect(mcpOne).toEqual(restOne);
    }
    const missing = await admin.callTool({ name: "get_issue", arguments: { id: "iss_nope" } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("issue_not_found");
  });

  it("get_integration_guide matches /integrate.md", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_integration_guide", arguments: {} });
    const rest = await (await api("/integrate.md")).text();
    expect(textOf(result)).toBe(rest);
    expect(rest).not.toContain("{{BASE_URL}}");
  });

  it("create_project → upsert_components → send_test_event → list_events round-trips", async () => {
    const client = await connect();
    const created = await client.callTool({ name: "create_project", arguments: { slug: "shop", name: "Shop" } });
    expect(created.isError).toBeFalsy();
    expect(JSON.parse(textOf(created)).project.slug).toBe("shop");

    const comps = await client.callTool({
      name: "upsert_components",
      arguments: { slug: "shop", components: [{ service: "web", component: "home", description: "Landing page" }] },
    });
    expect(comps.isError).toBeFalsy();

    const tok = await client.callTool({ name: "create_ingest_token", arguments: { slug: "shop" } });
    expect(JSON.parse(textOf(tok)).token).toMatch(/^vgi_/);

    const sent = await client.callTool({ name: "send_test_event", arguments: { slug: "shop" } });
    expect(sent.isError).toBeFalsy();

    const listed = JSON.parse(textOf(await client.callTool({ name: "list_events", arguments: { project: "shop", limit: 5 } })));
    expect(listed.events.length).toBe(1);

    const one = JSON.parse(textOf(await client.callTool({ name: "get_event", arguments: { id: listed.events[0].id } })));
    expect(one.id).toBe(listed.events[0].id);

    const projects = JSON.parse(textOf(await client.callTool({ name: "list_projects", arguments: {} })));
    expect(projects.projects[0].slug).toBe("shop");
    expect(JSON.parse(textOf(await client.callTool({ name: "get_project", arguments: { slug: "shop" } }))).project.slug).toBe("shop");
    const groups = JSON.parse(textOf(await client.callTool({ name: "list_event_groups", arguments: { project: "shop" } })));
    expect(groups.groups.length).toBe(1);
  });

  it("tool errors come back as isError with the REST error body", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_project", arguments: { slug: "nope" } });
    expect(result.isError).toBe(true);
    const rest = await (await api("/api/v1/projects/nope", { token: AGENT_TOKEN })).json();
    expect(JSON.parse(textOf(result))).toEqual(rest);
    expect(textOf(result)).toContain("project_not_found");
  });

  it("a legacy initialize POST still works (2025-era clients)", async () => {
    const r = await api("/mcp", {
      method: "POST",
      token: AGENT_TOKEN,
      headers: { accept: "application/json, text/event-stream" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      },
    });
    expect(r.status).toBe(200);
    // The SDK's stateless legacy leg always answers as a one-event SSE stream.
    const data = (await r.text()).split("\n").find((l) => l.startsWith("data: "));
    const body = JSON.parse(data!.slice(6)) as { result: { serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe("vigia");
  });

  it("a session with the read token lists only the read tools", async () => {
    const client = await connect(READ_TOKEN);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(READ_TOOL_NAMES);
    expect([...READ_TOOLS].sort()).toEqual(READ_TOOL_NAMES);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it("the read session's tools work and its write tools cannot be called", async () => {
    const admin = await connect();
    await admin.callTool({ name: "create_project", arguments: { slug: "shop", name: "Shop" } });
    await admin.callTool({ name: "send_test_event", arguments: { slug: "shop" } });

    const reader = await connect(READ_TOKEN);
    const listed = JSON.parse(textOf(await reader.callTool({ name: "list_events", arguments: { project: "shop" } })));
    expect(listed.events).toHaveLength(1);
    const guide = await reader.callTool({ name: "get_integration_guide", arguments: {} });
    expect(guide.isError).toBeFalsy();

    const writes: [string, Record<string, unknown>][] = [
      ["create_project", { slug: "evil", name: "Evil" }],
      ["create_ingest_token", { slug: "shop" }],
      ["upsert_components", { slug: "shop", components: [{ service: "web", component: "x", description: "x" }] }],
      ["send_test_event", { slug: "shop" }],
    ];
    for (const [name, args] of writes) {
      const outcome = await reader.callTool({ name, arguments: args }).then(
        (r) => r,
        (e: unknown) => ({ isError: true, thrown: String(e) }),
      );
      expect(outcome.isError, name).toBe(true);
    }
    const projects = JSON.parse(textOf(await admin.callTool({ name: "list_projects", arguments: {} })));
    expect(projects.projects.map((p: { slug: string }) => p.slug)).toEqual(["shop"]);
    const project = JSON.parse(textOf(await admin.callTool({ name: "get_project", arguments: { slug: "shop" } })));
    expect(project.tokens).toHaveLength(1);
    expect(project.components.map((c: { component: string }) => c.component)).not.toContain("x");
    const events = JSON.parse(textOf(await admin.callTool({ name: "list_events", arguments: { project: "shop" } })));
    expect(events.events).toHaveLength(1);
  });

  it("an unexpected tool error returns the generic internal_error body; the log has no secrets", async () => {
    const secret = "vgi_" + "s".repeat(43);
    const failingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return () => {
          throw new Error(`D1 exploded near token ${secret} (Bearer ${AGENT_TOKEN})`);
        };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = await connect(AGENT_TOKEN, (req) => app.fetch(req, { ...env, DB: failingDb }));
    const result = await client.callTool({ name: "list_projects", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toEqual({
      error: { code: "internal_error", message: "Unexpected server error. Retry; if it persists, check the Worker logs." },
    });
    expect(textOf(result)).not.toContain("exploded");
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("list_projects");
    expect(logged).toContain("exploded");
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain(AGENT_TOKEN);
  });

  it("/mcp requires the agent token", async () => {
    const r = await api("/mcp", { method: "POST", body: {}, headers: { accept: "application/json, text/event-stream" } });
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("missing_token");
  });
});
