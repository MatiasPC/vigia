import { exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { AGENT_TOKEN, api } from "./helpers";

describe("agent-facing docs", () => {
  it("integrate.md covers the ten steps and never leaks a placeholder", async () => {
    const md = await (await api("/integrate.md")).text();
    expect(md).not.toContain("app_ref");
    expect(md).toContain("metadata?, ref?");
    for (const s of [
      "VIGIA_URL",
      "VIGIA_INGEST_TOKEN",
      "NEXT_PUBLIC_",
      "onRequestError",
      "EdgeRuntime.waitUntil",
      "## Vigía",
      "send_test_event",
      "http://vigia.test/snippets/reporter.ts",
      "/api/health",
      "VIGIA_AGENT_TOKEN",
      "vercel env add VIGIA_INGEST_TOKEN production",
      "supabase secrets set",
      "unhandledRejection",
      "/api/client-error",
      "hour",
      "class IntegrationError",
      "plainErrorsExpected",
      "supabase db push",
      "never commit on `main`",
      "VIGIA_ENVIRONMENT=development",
    ])
      expect(md).toContain(s);
    expect(md).not.toContain("{{");
  });

  it("openapi.json lists every route with bearer auth", async () => {
    const doc = (await (await api("/api/v1/openapi.json")).json()) as any;
    expect(doc.openapi).toMatch(/^3\.1/);
    expect(doc.servers).toEqual([{ url: "http://vigia.test" }]);
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        "/api/v1/projects",
        "/api/v1/projects/{slug}",
        "/api/v1/projects/{slug}/tokens",
        "/api/v1/projects/{slug}/tokens/{id}",
        "/api/v1/projects/{slug}/components",
        "/api/v1/projects/{slug}/test-event",
        "/api/v1/events",
        "/api/v1/events/groups",
        "/api/v1/events/{id}",
        "/mcp",
        "/health",
        "/",
        "/integrate.md",
        "/llms.txt",
        "/snippets/reporter.ts",
        "/api/v1/openapi.json",
      ]),
    );
    expect(doc.paths["/api/v1/events"].post.security).toEqual([{ ingestAuth: [] }]);
    expect(doc.paths["/llms.txt"].get.security).toEqual([]);
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
    const eventBody = doc.paths["/api/v1/events"].post.requestBody.content["application/json"].schema;
    expect(JSON.stringify(eventBody)).toContain("severity");
    const params = doc.paths["/api/v1/events"].get.parameters.map((p: any) => p.name);
    expect(params).toEqual(expect.arrayContaining(["project", "since", "limit", "cursor"]));
    expect(doc.paths["/api/v1/events"].get.parameters.find((p: any) => p.name === "since").description).toMatch(/24h/);
  });

  it("llms.txt links the guide and the MCP endpoint", async () => {
    const txt = await (await api("/llms.txt")).text();
    for (const s of ["http://vigia.test/integrate.md", "http://vigia.test/api/v1/openapi.json", "http://vigia.test/snippets/reporter.ts", "http://vigia.test/mcp"])
      expect(txt).toContain(s);
    expect(txt).not.toContain("{{");
  });

  it("get_integration_guide returns the same text as /integrate.md", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("http://vigia.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
      fetch: (url, init) => exports.default.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    const res = await client.callTool({ name: "get_integration_guide", arguments: {} });
    const text = (res.content as { text: string }[])[0]!.text;
    expect(text).toBe(await (await api("/integrate.md")).text());
    const { tools } = await client.listTools();
    const create = tools.find((t) => t.name === "create_project")!;
    expect(create.description).toMatch(/slug/i);
    expect(JSON.stringify(tools.find((t) => t.name === "list_events")!.inputSchema)).toContain("24h");
  });
});
