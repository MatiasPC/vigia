import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../src/env";
import app from "../src/index";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

async function errorOf(r: Response) {
  return ((await r.json()) as { error: { code: string; message: string; hint?: string } }).error;
}

/** Calls the app with chosen secrets (the default bindings come from vitest.config.ts). */
function withSecrets(path: string, token: string, secrets: Partial<Bindings>, method = "GET") {
  return app.fetch(new Request(`https://vigia.test${path}`, { method, headers: { authorization: `Bearer ${token}` } }), {
    ...env,
    ...secrets,
  });
}

const INGEST_LIKE = "vgi_" + "a".repeat(43);

afterEach(() => vi.restoreAllMocks());

describe("agent auth", () => {
  it("no header -> 401 missing_token", async () => {
    const r = await api("/api/v1/projects");
    expect(r.status).toBe(401);
    expect((await errorOf(r)).code).toBe("missing_token");
  });
  it("blank bearer -> 401 missing_token", async () => {
    const r = await api("/api/v1/projects", { headers: { authorization: "Bearer   " } });
    expect(r.status).toBe(401);
    expect((await errorOf(r)).code).toBe("missing_token");
  });
  it("wrong agent token -> 401 invalid_token", async () => {
    const r = await api("/api/v1/projects", { token: "not-the-agent-token-0123456789abcdef" });
    expect(r.status).toBe(401);
    expect((await errorOf(r)).code).toBe("invalid_token");
  });
  it("ingest token on an agent route -> 403 wrong_token_type", async () => {
    const r = await api("/api/v1/projects", { token: INGEST_LIKE });
    expect(r.status).toBe(403);
    const e = await errorOf(r);
    expect(e.code).toBe("wrong_token_type");
    expect(e.hint).toBeTruthy();
  });
  it("AGENT_TOKEN too short or unset -> the caller gets the plain 401 of a wrong token; the hub logs why", async () => {
    const wrong = await errorOf(await api("/api/v1/projects", { token: "not-the-agent-token-0123456789abcdef" }));
    for (const AGENT_TOKEN of ["short", undefined]) {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const r = await withSecrets("/api/v1/projects", "whatever-token-0123456789abcdef", { AGENT_TOKEN });
      expect(r.status).toBe(401);
      expect(await errorOf(r)).toEqual(wrong);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).toContain("agent_token_not_configured");
      expect(logged).not.toContain("whatever-token");
      log.mockRestore();
    }
  });
  it("valid agent token passes", async () => {
    expect((await api("/api/v1/projects", { token: AGENT_TOKEN })).status).toBe(200);
  });
});

describe("read-only agent token (AGENT_READ_TOKEN, vgr_)", () => {
  let eventId: string;
  beforeEach(async () => {
    await resetDb();
    await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug: "shop", name: "Shop" } });
    await api("/api/v1/projects/shop/components", {
      method: "PUT",
      token: AGENT_TOKEN,
      body: { components: [{ service: "web", component: "home", description: "Landing" }] },
    });
    eventId = ((await (await api("/api/v1/projects/shop/test-event", { method: "POST", token: AGENT_TOKEN })).json()) as any).event_id;
  });

  it("reads every GET route", async () => {
    for (const path of [
      "/api/v1/projects",
      "/api/v1/projects/shop",
      "/api/v1/projects/shop/components",
      "/api/v1/events?project=shop",
      "/api/v1/events/groups?project=shop",
      `/api/v1/events/${eventId}`,
    ]) {
      const r = await api(path, { token: READ_TOKEN });
      expect(r.status, path).toBe(200);
    }
  });

  it("every write route refuses it with 403 read_only_token and changes nothing", async () => {
    const writes: [string, string, unknown?][] = [
      ["POST", "/api/v1/projects", { slug: "other", name: "Other" }],
      ["PATCH", "/api/v1/projects/shop", { name: "Renamed" }],
      ["POST", "/api/v1/projects/shop/tokens", { label: "x" }],
      ["DELETE", "/api/v1/projects/shop/tokens/tok_x"],
      ["PUT", "/api/v1/projects/shop/components", { components: [{ service: "web", component: "new", description: "x" }] }],
      ["DELETE", "/api/v1/projects/shop/components?service=web&component=home"],
      ["POST", "/api/v1/projects/shop/test-event"],
    ];
    for (const [method, path, body] of writes) {
      const r = await api(path, { method, token: READ_TOKEN, body });
      expect(r.status, `${method} ${path}`).toBe(403);
      const e = await errorOf(r);
      expect(e.code).toBe("read_only_token");
      expect(e.hint).toBeTruthy();
    }
    const project = (await (await api("/api/v1/projects/shop", { token: AGENT_TOKEN })).json()) as any;
    expect(project.project.name).toBe("Shop");
    const components = project.components.map((c: any) => c.component);
    expect(components).toContain("home");
    expect(components).not.toContain("new");
    expect(project.tokens).toHaveLength(1);
    const events = (await (await api("/api/v1/events?project=shop", { token: AGENT_TOKEN })).json()) as any;
    expect(events.events).toHaveLength(1);
    expect((await (await api("/api/v1/projects", { token: AGENT_TOKEN })).json()) as any).toMatchObject({ projects: [{ slug: "shop" }] });
  });

  it("an unknown vgr_ token -> 401 invalid_token", async () => {
    const r = await api("/api/v1/projects", { token: "vgr_" + "b".repeat(43) });
    expect(r.status).toBe(401);
    expect((await errorOf(r)).code).toBe("invalid_token");
  });

  it("the read token is never accepted as the admin token, even when AGENT_TOKEN has the same value", async () => {
    const r = await withSecrets("/api/v1/projects", READ_TOKEN, { AGENT_TOKEN: READ_TOKEN, AGENT_READ_TOKEN: READ_TOKEN }, "POST");
    expect(r.status).toBe(403);
    expect((await errorOf(r)).code).toBe("read_only_token");
  });

  it("AGENT_READ_TOKEN unset, short or without the vgr_ prefix -> plain 401, misconfiguration logged", async () => {
    for (const [AGENT_READ_TOKEN, sent] of [
      [undefined, READ_TOKEN],
      ["vgr_short", "vgr_short"],
      ["no-prefix-read-token-0123456789abcdef", "no-prefix-read-token-0123456789abcdef"],
    ] as const) {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const r = await withSecrets("/api/v1/projects", sent, { AGENT_READ_TOKEN });
      expect(r.status).toBe(401);
      expect((await errorOf(r)).code).toBe("invalid_token");
      if (AGENT_READ_TOKEN !== undefined) {
        const logged = JSON.stringify(log.mock.calls);
        expect(logged).toContain("agent_read_token_not_configured");
        expect(logged).not.toContain(AGENT_READ_TOKEN);
      }
      log.mockRestore();
    }
  });
});

describe("token-type confusion: each kind is refused where it does not belong", () => {
  let ingestToken: string;
  beforeEach(async () => {
    await resetDb();
    const created = (await (await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug: "shop", name: "Shop" } })).json()) as any;
    ingestToken = created.ingest_token.token;
  });
  const event = { service: "web", component: "home", type: "error", message: "boom" };

  it("ingest token (vgi_): refused on read routes, write routes and /mcp", async () => {
    for (const [method, path] of [
      ["GET", "/api/v1/projects"],
      ["GET", "/api/v1/events"],
      ["POST", "/api/v1/projects"],
      ["POST", "/mcp"],
    ]) {
      const r = await api(path!, { method, token: ingestToken, body: method === "POST" ? {} : undefined });
      expect(r.status, `${method} ${path}`).toBe(403);
      expect((await errorOf(r)).code).toBe("wrong_token_type");
    }
  });

  it("read token (vgr_): refused on ingest (wrong_token_type) and on writes (read_only_token)", async () => {
    const ingest = await api("/api/v1/events", { method: "POST", token: READ_TOKEN, body: event });
    expect(ingest.status).toBe(403);
    expect((await errorOf(ingest)).code).toBe("wrong_token_type");
    const write = await api("/api/v1/projects", { method: "POST", token: READ_TOKEN, body: { slug: "x", name: "x" } });
    expect(write.status).toBe(403);
    expect((await errorOf(write)).code).toBe("read_only_token");
  });

  it("admin token (AGENT_TOKEN): refused on ingest", async () => {
    const r = await api("/api/v1/events", { method: "POST", token: AGENT_TOKEN, body: event });
    expect(r.status).toBe(403);
    expect((await errorOf(r)).code).toBe("wrong_token_type");
  });

  it("each kind works where it belongs", async () => {
    expect((await api("/api/v1/events", { method: "POST", token: ingestToken, body: event })).status).toBe(202);
    expect((await api("/api/v1/events", { token: READ_TOKEN })).status).toBe(200);
    expect((await api("/api/v1/projects/shop/tokens", { method: "POST", token: AGENT_TOKEN, body: {} })).status).toBe(201);
  });
});
