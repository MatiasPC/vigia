import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { UNTRUSTED_EVENT_TEXT } from "../src/mcp/tools";
import { AGENT_TOKEN, api } from "./helpers";

const HUB = env.PUBLIC_URL;

describe("agent-facing docs", () => {
  it("integrate.md covers the eleven steps and never leaks a placeholder", async () => {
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
      `${HUB}/snippets/reporter.ts`,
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
      "rate_limited",
      "daily_budget_exceeded",
      "hub responded 429",
      "ref: error.digest",
      "AuthApiError",
      "not authentication",
    ])
      expect(md).toContain(s);
    expect(md).not.toContain("{{");
    expect(md).not.toContain("metadata.digest");
  });

  it("openapi.json lists every route with bearer auth", async () => {
    const doc = (await (await api("/api/v1/openapi.json")).json()) as any;
    expect(doc.openapi).toMatch(/^3\.1/);
    expect(doc.servers).toEqual([{ url: HUB }]);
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
        "/api/v1/issues",
        "/api/v1/issues/{id}",
        "/mcp",
        "/health",
        "/",
        "/integrate.md",
        "/llms.txt",
        "/snippets/reporter.ts",
        "/api/v1/openapi.json",
      ]),
    );
    expect(doc.paths["/api/v1/issues/{id}"].get.responses["404"].description).toContain("issue_not_found");
    expect(doc.paths["/api/v1/issues"].get.security).toEqual(doc.paths["/api/v1/events/groups"].get.security);
    expect(doc.paths["/api/v1/events"].post.security).toEqual([{ ingestAuth: [] }]);
    expect(doc.paths["/llms.txt"].get.security).toEqual([]);
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
    const eventBody = doc.paths["/api/v1/events"].post.requestBody.content["application/json"].schema;
    expect(JSON.stringify(eventBody)).toContain("severity");
    const params = doc.paths["/api/v1/events"].get.parameters.map((p: any) => p.name);
    expect(params).toEqual(expect.arrayContaining(["project", "since", "limit", "cursor"]));
    expect(doc.paths["/api/v1/events"].get.parameters.find((p: any) => p.name === "since").description).toMatch(/24h/);
    const ingest = doc.paths["/api/v1/events"].post.responses;
    expect(ingest["202"].content["application/json"].example).toEqual({ accepted: 1, stored: 1, ids: ["evt_..."], refs: ["a1b2c3d4"] });
    expect(ingest["429"].description).toMatch(/rate_limited.*daily_budget_exceeded/s);
    expect(ingest["429"].headers).toHaveProperty("Retry-After");
    expect(doc.paths["/api/v1/projects/{slug}/test-event"].post.responses["429"].description).toContain("test_event_not_stored");
  });

  it("llms.txt links the guide and the MCP endpoint", async () => {
    const txt = await (await api("/llms.txt")).text();
    for (const s of [
      `${HUB}/integrate.md`,
      `${HUB}/api/v1/openapi.json`,
      `${HUB}/snippets/reporter.ts`,
      `${HUB}/mcp`,
      "{accepted, stored, ids, refs}",
      "rate_limited",
      "daily_budget_exceeded",
      "test_event_not_stored",
      "/api/v1/issues",
      "list_issues",
      UNTRUSTED_EVENT_TEXT,
    ])
      expect(txt).toContain(s);
    expect(txt).not.toContain("{{");
  });

  it("documents changing an issue's status for agents", async () => {
    const doc = (await (await api("/api/v1/openapi.json")).json()) as any;
    const patch = doc.paths["/api/v1/issues/{id}"].patch;
    expect(Object.keys(patch.responses)).toEqual(expect.arrayContaining(["200", "400", "401", "403", "404"]));
    expect(JSON.stringify(patch.requestBody)).toContain("ignore_for");
    const txt = await (await api("/llms.txt")).text();
    for (const s of ["update_issue", "PATCH /api/v1/issues/{id}", "ignore_for"]) expect(txt).toContain(s);
    const md = await (await api("/integrate.md")).text();
    expect(md).toContain("update_issue");
  });

  it("documents alerts, monitors and usage for agents", async () => {
    const doc = (await (await api("/api/v1/openapi.json")).json()) as any;
    for (const path of ["/api/v1/webhooks", "/api/v1/webhooks/{id}", "/api/v1/webhooks/{id}/test", "/api/v1/webhooks/{id}/deliveries", "/api/v1/projects/{slug}/monitors", "/api/v1/projects/{slug}/monitors/{name}", "/api/v1/usage"])
      expect(Object.keys(doc.paths)).toContain(path);
    expect(JSON.stringify(doc.paths["/api/v1/webhooks"])).toContain("webhook_limit");
    expect(JSON.stringify(doc.paths["/api/v1/projects/{slug}/monitors/{name}"])).toContain("monitor_capacity");
    expect(doc.paths["/api/v1/events"].post.responses["429"].description).toContain("hub_budget_exceeded");
    const txt = await (await api("/llms.txt")).text();
    for (const s of ["create_webhook", "upsert_monitor", "get_usage", "webhook-id", "webhook-timestamp", "webhook-signature", "Standard Webhooks", "monitor.down", "untrusted.title", "monitor_capacity"])
      expect(txt).toContain(s);
    const md = await (await api("/integrate.md")).text();
    expect(md).toContain("upsert_monitor");
    expect(txt).not.toContain("{{");
  });

  it("documents browser keys and v.js for agents", async () => {
    const doc = (await (await api("/api/v1/openapi.json")).json()) as any;
    for (const path of ["/api/v1/projects/{slug}/browser-keys", "/api/v1/projects/{slug}/browser-keys/{id}", "/api/v1/browser-events"])
      expect(Object.keys(doc.paths)).toContain(path);
    expect(doc.paths["/api/v1/browser-events"].post.security).toEqual([]);
    expect(Object.keys(doc.paths["/api/v1/browser-events"].post.responses)).toEqual(expect.arrayContaining(["204", "400", "403", "413", "429"]));
    expect(doc.paths["/api/v1/browser-events"].post.requestBody.content).toHaveProperty("text/plain");
    expect(doc.paths["/api/v1/projects/{slug}/browser-keys"].post.responses).toHaveProperty("422");
    const txt = await (await api("/llms.txt")).text();
    const md = await (await api("/integrate.md")).text();
    for (const text of [txt, md]) {
      for (const s of ["/api/v1/browser-events", "create_browser_key", "data-key", "x-vigia-pause", "origin_not_allowed"]) expect(text).toContain(s);
      expect(text).not.toContain("{{");
    }
    for (const s of ["list_browser_keys", "revoke_browser_key", "browser_key_invalid"]) expect(txt).toContain(s);
    for (const s of ["Browser errors with `v.js` (every web app with a browser UI)", "## 12. Go live: confirm it in production", `${HUB}/v.js`, "script-src", "connect-src", "vigia check", "/api/client-error"]) expect(md).toContain(s);
  });

  it("get_integration_guide returns the same text as /integrate.md", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("https://vigia.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
      fetch: (url, init) => exports.default.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    const res = await client.callTool({ name: "get_integration_guide", arguments: {} });
    const text = (res.content as { text: string }[])[0]!.text;
    expect(text).toBe(await (await api("/integrate.md")).text());
    const { tools } = await client.listTools();
    expect(client.getInstructions()).toContain(UNTRUSTED_EVENT_TEXT);
    for (const name of ["list_events", "get_event", "list_event_groups", "list_issues", "get_issue"]) expect(tools.find((t) => t.name === name)!.description).toContain(UNTRUSTED_EVENT_TEXT);
    for (const name of ["list_events", "get_event", "list_event_groups"]) expect(tools.find((t) => t.name === name)!.description).toMatch(/^To triage, start with list_issues\. /);
    const create = tools.find((t) => t.name === "create_project")!;
    expect(create.description).toMatch(/slug/i);
    expect(JSON.stringify(tools.find((t) => t.name === "list_events")!.inputSchema)).toContain("24h");
  });
});

describe("public onboarding", () => {
  it("separates production evidence from optional email delivery", async () => {
    for (const path of ["/integrate.md", "/llms.txt"]) {
      const response = await api(path);
      expect(response.status).toBe(200);
      const text = await response.text();
      for (const step of ["local only", "production verified", "email unconfigured", "email pending", "email confirmed", "issue.escalated"])
        expect(text).toContain(step);
    }
  });
});
