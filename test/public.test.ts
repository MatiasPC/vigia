import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/version";
import { api } from "./helpers";

describe("public routes", () => {
  it("GET /health is public and reports ok", async () => {
    const r = await api("/health");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "ok", service: "vigia", version: VERSION });
  });
  it("unknown routes return the agent error shape", async () => {
    const r = await api("/nope");
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: { code: "not_found", message: expect.any(String), hint: "See /llms.txt for the API map" } });
  });
  it("GET /integrate.md interpolates the hub URL", async () => {
    const r = await api("/integrate.md");
    expect(r.headers.get("content-type")).toContain("text/markdown");
    expect(await r.text()).toContain(`Hub: ${env.PUBLIC_URL}`);
  });
  it("migrations created every table", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
    expect(results.map((t) => t.name)).toEqual(expect.arrayContaining(["projects", "ingest_tokens", "components", "events", "event_counters", "rate_limits"]));
  });
});
