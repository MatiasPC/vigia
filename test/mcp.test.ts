import { beforeEach, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { UNTRUSTED_EVENT_TEXT } from "../src/mcp/tools";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

beforeEach(resetDb);

async function connect(): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL("https://vigia.test/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
    fetch: (url, init) => exports.default.fetch(new Request(url, init)),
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
    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_ingest_token",
      "create_project",
      "get_event",
      "get_integration_guide",
      "get_project",
      "list_event_groups",
      "list_events",
      "list_projects",
      "send_test_event",
      "upsert_components",
    ]);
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

  it("get_integration_guide matches /integrate.md", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_integration_guide", arguments: {} });
    const rest = await (await api("/integrate.md")).text();
    expect(textOf(result)).toBe(rest);
    expect(rest).not.toContain("{{BASE_URL}}");
  });

  it("create_project → upsert_components → send_test_event → list_events round-trips", async () => {
    const client = await connect();
    const created = await client.callTool({ name: "create_project", arguments: { slug: "adp", name: "ADP CRM" } });
    expect(created.isError).toBeFalsy();
    expect(JSON.parse(textOf(created)).project.slug).toBe("adp");

    const comps = await client.callTool({
      name: "upsert_components",
      arguments: { slug: "adp", components: [{ service: "web", component: "home", description: "Landing page" }] },
    });
    expect(comps.isError).toBeFalsy();

    const tok = await client.callTool({ name: "create_ingest_token", arguments: { slug: "adp" } });
    expect(JSON.parse(textOf(tok)).token).toMatch(/^vgi_/);

    const sent = await client.callTool({ name: "send_test_event", arguments: { slug: "adp" } });
    expect(sent.isError).toBeFalsy();

    const listed = JSON.parse(textOf(await client.callTool({ name: "list_events", arguments: { project: "adp", limit: 5 } })));
    expect(listed.events.length).toBe(1);

    const one = JSON.parse(textOf(await client.callTool({ name: "get_event", arguments: { id: listed.events[0].id } })));
    expect(one.id).toBe(listed.events[0].id);

    const projects = JSON.parse(textOf(await client.callTool({ name: "list_projects", arguments: {} })));
    expect(projects.projects[0].slug).toBe("adp");
    expect(JSON.parse(textOf(await client.callTool({ name: "get_project", arguments: { slug: "adp" } }))).project.slug).toBe("adp");
    const groups = JSON.parse(textOf(await client.callTool({ name: "list_event_groups", arguments: { project: "adp" } })));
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

  it("/mcp requires the agent token", async () => {
    const r = await api("/mcp", { method: "POST", body: {}, headers: { accept: "application/json, text/event-stream" } });
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("missing_token");
  });
});
