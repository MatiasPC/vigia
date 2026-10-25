import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import app from "../src/index";
import { AGENT_TOKEN, api } from "./helpers";

async function errorOf(r: Response) {
  return ((await r.json()) as { error: { code: string; hint?: string } }).error;
}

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
    const r = await api("/api/v1/projects", { token: "vgi_" + "a".repeat(43) });
    expect(r.status).toBe(403);
    const e = await errorOf(r);
    expect(e.code).toBe("wrong_token_type");
    expect(e.hint).toBeTruthy();
  });
  it("AGENT_TOKEN too short or unset -> 503 agent_token_not_configured", async () => {
    for (const AGENT of ["short", undefined]) {
      const r = await app.fetch(
        new Request("https://vigia.test/api/v1/projects", { headers: { authorization: "Bearer whatever-token" } }),
        { DB: env.DB, AGENT_TOKEN: AGENT },
      );
      expect(r.status).toBe(503);
      expect((await errorOf(r)).code).toBe("agent_token_not_configured");
    }
  });
  it("valid agent token passes", async () => {
    expect((await api("/api/v1/projects", { token: AGENT_TOKEN })).status).toBe(200);
  });
});
