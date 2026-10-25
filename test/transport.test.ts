import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bindings } from "../src/env";
import app from "../src/index";
import { AGENT_TOKEN, ORIGIN, api, meteredDb, resetDb } from "./helpers";

const DEPLOYED_URL = "https://vigia.matiasperaltacharro.workers.dev";
const err = async (r: Response) => ((await r.json()) as { error: { code: string; message: string; hint?: string } }).error;

/** Calls the app in-process, so the test can see whether the request body was read and D1 was used. */
async function direct(url: string, init: RequestInit = {}, bindings: Partial<Bindings> = {}) {
  const metered = meteredDb();
  const req = new Request(url, init);
  const res = await app.fetch(req, { ...env, DB: metered.db, ...bindings });
  return { res, req, statements: metered.statements() };
}

beforeEach(resetDb);

describe("https only", () => {
  it("plain-http GET and HEAD without a token get a 308 to the same https URL", async () => {
    for (const method of ["GET", "HEAD"]) {
      const { res, statements } = await direct("http://vigia.test/api/v1/events/groups?project=adp&since=24h", { method });
      expect(res.status).toBe(308);
      expect(res.headers.get("location")).toBe("https://vigia.test/api/v1/events/groups?project=adp&since=24h");
      expect(statements).toBe(0);
    }
  });

  it("a plain-http request carrying a token gets 403 https_required even for GET/HEAD, saying to rotate it", async () => {
    const tokens = [AGENT_TOKEN, "vgi_" + "k".repeat(43), "vgr_" + "r".repeat(43)];
    for (const method of ["GET", "HEAD"]) {
      for (const token of tokens) {
        const { res, statements } = await direct("http://vigia.test/api/v1/events?project=adp", {
          method,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status, `${method} ${token.slice(0, 4)}`).toBe(403);
        expect(res.headers.get("location")).toBeNull();
        expect(statements).toBe(0);
        if (method === "GET") {
          const text = await res.text();
          expect(text).not.toContain(token);
          const e = JSON.parse(text).error;
          expect(e.code).toBe("https_required");
          expect(e.message).toMatch(/unencrypted/);
          expect(e.message).toMatch(/rotate/i);
          expect(e.message).toContain(`${DEPLOYED_URL}`);
          expect(e.hint).toBeTruthy();
        }
      }
    }
  });

  it("any other plain-http method gets 403 https_required before the body or the token is read", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const body = method === "OPTIONS" ? undefined : '{"service":"web","component":"home","type":"error","message":"x"}';
      const { res, req, statements } = await direct("http://vigia.test/api/v1/events", {
        method,
        headers: { authorization: "Bearer vgi_" + "a".repeat(43), "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(403);
      const e = await err(res);
      expect(e.code).toBe("https_required");
      expect(e.message).toMatch(/https:\/\//);
      expect(e.message).toMatch(/rotate/i);
      expect(req.bodyUsed).toBe(false);
      expect(statements).toBe(0); // no ingest-token lookup
    }
  });

  it("the /mcp endpoint is refused over plain http too", async () => {
    const r = await exports.default.fetch(
      new Request("http://vigia.test/mcp", { method: "POST", headers: { authorization: `Bearer ${AGENT_TOKEN}` }, body: "{}" }),
    );
    expect(r.status).toBe(403);
    expect((await err(r)).code).toBe("https_required");
  });

  it("loopback hosts are exempt on any port, so wrangler dev keeps working", async () => {
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "http://localhost"]) {
      expect((await exports.default.fetch(new Request(`${origin}/health`))).status).toBe(200);
      const created = await exports.default.fetch(
        new Request(`${origin}/api/v1/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ slug: "loop", name: "Loop" }),
        }),
      );
      expect([201, 409]).toContain(created.status);
    }
  });

  it("hosts that only look like loopback are not exempt", async () => {
    for (const origin of ["http://localhost.attacker.example", "http://127.0.0.1.nip.io", "http://vigia.test"]) {
      expect((await exports.default.fetch(new Request(`${origin}/health`, { redirect: "manual" }))).status).toBe(308);
    }
  });
});

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

function expectSecurityHeaders(r: Response, what: string) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(r.headers.get(k), `${what}: ${k}`).toBe(v);
}

async function mcpInitialize(headers: Record<string, string> = {}) {
  return api("/mcp", {
    method: "POST",
    token: AGENT_TOKEN,
    headers: { accept: "application/json, text/event-stream", ...headers },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    },
  });
}

describe("security headers", () => {
  it("every response carries them: public, API, errors, redirects and MCP", async () => {
    const cases: [string, Promise<Response>][] = [
      ["/", api("/")],
      ["/health", api("/health")],
      ["/integrate.md", api("/integrate.md")],
      ["/llms.txt", api("/llms.txt")],
      ["/snippets/reporter.ts", api("/snippets/reporter.ts")],
      ["openapi", api("/api/v1/openapi.json")],
      ["404", api("/nope")],
      ["401", api("/api/v1/projects")],
      ["200 api", api("/api/v1/projects", { token: AGENT_TOKEN })],
      ["422", api("/api/v1/events?since=nope", { token: AGENT_TOKEN })],
      ["308", exports.default.fetch(new Request("http://vigia.test/health", { redirect: "manual" }))],
      ["403 https", exports.default.fetch(new Request("http://vigia.test/api/v1/projects", { method: "POST" }))],
      ["mcp", mcpInitialize()],
      ["mcp 403 origin", mcpInitialize({ origin: "https://evil.example" })],
    ];
    for (const [what, p] of cases) expectSecurityHeaders(await p, what);
  });

  it("/api/* and /mcp are never cached; public docs may be", async () => {
    for (const r of [
      await api("/api/v1/projects", { token: AGENT_TOKEN }),
      await api("/api/v1/projects"),
      await api("/api/v1/openapi.json"),
      await api("/api/v1/events/nope", { token: AGENT_TOKEN }),
      await mcpInitialize(),
      await api("/mcp", { method: "POST", body: {} }),
    ]) {
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    expect((await api("/integrate.md")).headers.get("cache-control")).not.toBe("no-store");
  });

  it("snippets are served as plain text", async () => {
    expect((await api("/snippets/reporter.ts")).headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });
});

describe("/mcp refuses browser origins", () => {
  it("any Origin header -> 403 origin_not_allowed, before auth", async () => {
    for (const origin of ["https://evil.example", ORIGIN, "null"]) {
      const r = await mcpInitialize({ origin });
      expect(r.status).toBe(403);
      const e = await err(r);
      expect(e.code).toBe("origin_not_allowed");
      expect(e.hint).toBeTruthy();
    }
    const anonymous = await api("/mcp", { method: "POST", body: {}, headers: { origin: "https://evil.example" } });
    expect(anonymous.status).toBe(403);
  });

  it("a request without Origin (CLI clients) still works", async () => {
    expect((await mcpInitialize()).status).toBe(200);
  });
});

describe("printed URLs come from PUBLIC_URL", () => {
  it("wrangler.jsonc sets the deployed URL", () => {
    expect(env.PUBLIC_URL).toBe(DEPLOYED_URL);
  });

  it("guide, llms.txt, OpenAPI and the MCP guide ignore the request's host and scheme", async () => {
    const spoofed = "https://attacker.example";
    const at = (path: string) => exports.default.fetch(new Request(`${spoofed}${path}`));
    const guide = await (await at("/integrate.md")).text();
    const llms = await (await at("/llms.txt")).text();
    const openapi = (await (await at("/api/v1/openapi.json")).json()) as { servers: { url: string }[] };
    for (const text of [guide, llms]) {
      expect(text).toContain(`${DEPLOYED_URL}/`);
      expect(text).not.toContain("attacker.example");
      expect(text).not.toContain("vigia.test");
    }
    expect(openapi.servers).toEqual([{ url: DEPLOYED_URL }]);

    const transport = new StreamableHTTPClientTransport(new URL(`${spoofed}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
      fetch: (url, init) => exports.default.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    const res = await client.callTool({ name: "get_integration_guide", arguments: {} });
    expect((res.content as { text: string }[])[0]!.text).toBe(guide);
  });

  it("falls back to the request origin only when PUBLIC_URL is unset (local dev)", async () => {
    for (const PUBLIC_URL of [undefined, ""]) {
      const { res } = await direct("http://localhost:8787/llms.txt", {}, { PUBLIC_URL });
      const text = await res.text();
      expect(text).toContain("http://localhost:8787/integrate.md");
      expect(text).not.toContain(DEPLOYED_URL);
    }
    const { res } = await direct("http://localhost:8787/llms.txt", {}, { PUBLIC_URL: "https://hub.example/" });
    const text = await res.text();
    expect(text).toContain("https://hub.example/integrate.md");
    expect(text).not.toContain("localhost");
  });
});
