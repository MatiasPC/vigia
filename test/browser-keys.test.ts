import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { findBrowserKey, originAllowed, parseOriginPattern, resetBrowserKeyCache } from "../src/services/browser-keys";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown, token = AGENT_TOKEN) => api(path, { method, token, body });
const ORIGINS = ["https://shop.example.com"];

async function project(): Promise<void> {
  await agent("/api/v1/projects", "POST", { slug: "shop", name: "Shop" });
}
async function makeKey(origins: string[] = ORIGINS): Promise<{ id: string; key: string }> {
  return (await (await agent("/api/v1/projects/shop/browser-keys", "POST", { allowed_origins: origins })).json()) as { id: string; key: string };
}

describe("browser keys", () => {
  beforeEach(async () => {
    await resetDb();
    resetBrowserKeyCache();
    await project();
  });

  it("creates a key shown once, stores only its hash, and lists without it", async () => {
    const res = await agent("/api/v1/projects/shop/browser-keys", "POST", { label: "web", allowed_origins: ORIGINS });
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body.key).toMatch(/^vgb_[A-Za-z0-9]{32}$/);
    expect(body.id).toMatch(/^bk_/);
    expect(body.allowed_origins).toEqual(ORIGINS);
    const row = await env.DB.prepare("SELECT key_hash FROM browser_keys WHERE id = ?").bind(body.id).first<{ key_hash: string }>();
    expect(row!.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.key_hash).not.toBe(body.key);

    const list = await agent("/api/v1/projects/shop/browser-keys");
    const text = await list.text();
    expect(text).not.toContain(body.key);
    expect(text).not.toContain(row!.key_hash);
    expect(JSON.parse(text).browser_keys).toEqual([
      { id: body.id, label: "web", allowed_origins: ORIGINS, created_at: body.created_at, revoked_at: null },
    ]);
  });

  it("revokes a key, 404 for an unknown id, 404 for an unknown project", async () => {
    const { id } = await makeKey();
    expect((await agent(`/api/v1/projects/shop/browser-keys/${id}`, "DELETE")).status).toBe(200);
    const row = await env.DB.prepare("SELECT revoked_at FROM browser_keys WHERE id = ?").bind(id).first<{ revoked_at: string | null }>();
    expect(row!.revoked_at).not.toBeNull();
    expect((await agent("/api/v1/projects/shop/browser-keys/bk_nope", "DELETE")).status).toBe(404);
    expect((await agent("/api/v1/projects/nope/browser-keys")).status).toBe(404);
  });

  it("is admin-only: the read token gets 403 on all three routes, no token 401", async () => {
    const { id } = await makeKey();
    for (const [path, method, body] of [
      ["/api/v1/projects/shop/browser-keys", "GET", undefined],
      ["/api/v1/projects/shop/browser-keys", "POST", { allowed_origins: ORIGINS }],
      [`/api/v1/projects/shop/browser-keys/${id}`, "DELETE", undefined],
    ] as const) {
      expect((await agent(path, method, body, READ_TOKEN)).status).toBe(403);
      expect((await api(path, { method })).status).toBe(401);
    }
  });

  it("refuses bad origin lists with 422 on allowed_origins", async () => {
    const bad: string[][] = [
      ["http://example.com"],
      ["https://example.com/"],
      ["https://example.com/x"],
      ["https://user@example.com"],
      ["*.example.com"],
      ["https://*"],
      ["http://localhost:3000"],
      [],
      Array.from({ length: 11 }, (_, i) => `https://a${i}.example.com`),
    ];
    for (const allowed_origins of bad) {
      const res = await agent("/api/v1/projects/shop/browser-keys", "POST", { allowed_origins });
      expect(res.status, JSON.stringify(allowed_origins)).toBe(422);
      expect(((await res.json()) as any).error.field).toContain("allowed_origins");
    }
  });

  it("accepts the allowed origin forms", async () => {
    const ok = ["https://terraza.example.com", "https://*.example.com", "http://localhost:*", "https://example.com:8443"];
    const res = await agent("/api/v1/projects/shop/browser-keys", "POST", { allowed_origins: ok });
    expect(res.status).toBe(201);
    for (const p of ok) expect(() => parseOriginPattern(p)).not.toThrow();
  });

  it("matches origins: wildcard covers deep subdomains but not the apex; ports must match", () => {
    expect(originAllowed(["https://*.example.com"], "https://a.example.com")).toBe(true);
    expect(originAllowed(["https://*.example.com"], "https://a.b.example.com")).toBe(true);
    expect(originAllowed(["https://*.example.com"], "https://example.com")).toBe(false);
    expect(originAllowed(["https://*.example.com"], "https://evilexample.com")).toBe(false);
    expect(originAllowed(["https://*.example.com"], "https://a.example.com.evil.com")).toBe(false);
    expect(originAllowed(["https://example.com"], "https://example.com:8443")).toBe(false);
    expect(originAllowed(["https://example.com:8443"], "https://example.com")).toBe(false);
    expect(originAllowed(["https://example.com:8443"], "https://example.com:8443")).toBe(true);
    expect(originAllowed(["https://example.com"], "http://example.com")).toBe(false);
    expect(originAllowed(["http://localhost:*"], "http://localhost:5173")).toBe(true);
    expect(originAllowed(["http://localhost:*"], "https://localhost:5173")).toBe(false);
    expect(originAllowed(["https://example.com"], "null")).toBe(false);
    expect(originAllowed(["https://example.com"], "https://example.com/x")).toBe(false);
  });

  it("findBrowserKey caches for 60 s on an injectable clock, then sees the revocation", async () => {
    const { id, key } = await makeKey();
    const t0 = new Date("2026-12-10T12:00:00Z");
    expect((await findBrowserKey(env.DB, key, t0))!.id).toBe(id);
    await agent(`/api/v1/projects/shop/browser-keys/${id}`, "DELETE");
    expect((await findBrowserKey(env.DB, key, new Date(t0.getTime() + 59_000)))!.id).toBe(id);
    expect(await findBrowserKey(env.DB, key, new Date(t0.getTime() + 61_000))).toBeNull();
  });

  it("findBrowserKey returns null for unknown keys and never matches a hash", async () => {
    const { key } = await makeKey();
    const now = new Date();
    expect(await findBrowserKey(env.DB, "vgb_" + "a".repeat(32), now)).toBeNull();
    const row = await env.DB.prepare("SELECT key_hash FROM browser_keys").first<{ key_hash: string }>();
    expect(await findBrowserKey(env.DB, row!.key_hash, now)).toBeNull();
    expect(await findBrowserKey(env.DB, key, now)).not.toBeNull();
  });
});
