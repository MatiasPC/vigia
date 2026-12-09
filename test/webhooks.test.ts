import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_WEBHOOKS, WEBHOOK_DELIVERIES_KEPT } from "../src/config";
import { signStandardWebhook } from "../src/lib/standard-webhooks";
import { deliver, getWebhookRow, type FetchBudget, type WebhookRow } from "../src/services/webhooks";
import { AGENT_TOKEN, READ_TOKEN, api, resetDb } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const create = (url = "https://receiver.example.com/hook", extra: object = {}) => agent("/api/v1/webhooks", "POST", { url, ...extra });
const makeHook = async (): Promise<WebhookRow> => {
  const b = (await (await create()).json()) as any;
  return getWebhookRow(env.DB, b.webhook.id);
};
const budget = (n = 10): FetchBudget => ({ remaining: n });
const opts = (f: typeof fetch, b = budget(), extra: object = {}) => ({ fetch: f, now: new Date("2026-12-09T12:00:00Z"), budget: b, retryDelayMs: 0, ...extra });
const respond = (...statuses: number[]) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("", { status: statuses[Math.min(calls.length - 1, statuses.length - 1)] });
  }) as unknown as typeof fetch;
  return { f, calls };
};

describe("webhooks", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("creates a webhook and shows the secret once", async () => {
    const r = await create("https://receiver.example.com/hook", { events: ["issue.new"] });
    expect(r.status).toBe(201);
    const b = (await r.json()) as any;
    expect(b.secret).toMatch(/^whsec_/);
    expect(b.webhook).toMatchObject({ id: expect.stringMatching(/^whk_/), events: ["issue.new"], project: null });
    const list = (await (await agent("/api/v1/webhooks")).json()) as any;
    expect(list.webhooks).toHaveLength(1);
    expect(list.webhooks[0].last_delivery).toBeNull();
    expect(JSON.stringify(list)).not.toContain(b.secret);
    expect(JSON.stringify(list)).not.toContain("secret");
  });

  it("can be limited to a project and deleted", async () => {
    await agent("/api/v1/projects", "POST", { slug: "shop", name: "Shop" });
    const b = (await (await create("https://receiver.example.com/hook", { project: "shop" })).json()) as any;
    expect(b.webhook.project).toBe("shop");
    expect((await create("https://receiver.example.com/hook", { project: "nope" })).status).toBe(404);
    expect((await agent(`/api/v1/webhooks/${b.webhook.id}`, "DELETE")).status).toBe(200);
    expect((await agent(`/api/v1/webhooks/${b.webhook.id}`, "DELETE")).status).toBe(404);
  });

  it("rejects http urls and a 21st webhook", async () => {
    const bad = await create("http://receiver.example.com/hook");
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as any).error.code).toBe("invalid_url");
    expect(((await (await create("not a url")).json()) as any).error.code).toBe("invalid_url");
    for (let i = 0; i < MAX_WEBHOOKS; i++) expect((await create(`https://receiver.example.com/${i}`)).status).toBe(201);
    const over = await create();
    expect(over.status).toBe(409);
    expect(((await over.json()) as any).error.code).toBe("webhook_limit");
  });

  it("read token cannot list or create webhooks", async () => {
    const list = await api("/api/v1/webhooks", { token: READ_TOKEN });
    expect(list.status).toBe(403);
    expect(((await list.json()) as any).error.code).toBe("read_only_token");
    expect((await api("/api/v1/webhooks", { method: "POST", token: READ_TOKEN, body: { url: "https://a.example.com" } })).status).toBe(403);
    expect((await api("/api/v1/webhooks/whk_x/deliveries", { token: READ_TOKEN })).status).toBe(403);
  });

  it("test delivers a signed request", async () => {
    const hook = await makeHook();
    const { f, calls } = respond(200);
    const res = await deliver(env.DB, hook, "test", { message: "hi" }, opts(f));
    expect(res).toMatchObject({ status: "delivered", http_status: 200, attempts: 1 });
    expect(calls).toHaveLength(1);
    const init = calls[0].init;
    const h = init.headers as Record<string, string>;
    expect(calls[0].url).toBe("https://receiver.example.com/hook");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(h["content-type"]).toBe("application/json");
    expect(h["webhook-id"]).toMatch(/^msg_/);
    expect(h["webhook-signature"]).toBe(await signStandardWebhook(hook.secret, h["webhook-id"], Number(h["webhook-timestamp"]), init.body as string));
    expect(JSON.parse(init.body as string)).toEqual({ message: "hi" });
    const row = await env.DB.prepare("SELECT * FROM webhook_deliveries").first<any>();
    expect(row).toMatchObject({ id: h["webhook-id"], webhook_id: hook.id, type: "test", status: "delivered", http_status: 200, attempts: 1 });
    const list = (await (await agent("/api/v1/webhooks")).json()) as any;
    expect(list.webhooks[0].last_delivery).toMatchObject({ status: "delivered", type: "test" });
    const dl = (await (await agent(`/api/v1/webhooks/${hook.id}/deliveries?limit=5`)).json()) as any;
    expect(dl.deliveries).toHaveLength(1);
  });

  afterEach(() => vi.restoreAllMocks());

  it("POST /:id/test reports failed when the fetch fails, without throwing", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const b = (await (await create("https://receiver.invalid/")).json()) as any;
    const r = await agent(`/api/v1/webhooks/${b.webhook.id}/test`, "POST");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "failed" });
  });

  it("retries once on 5xx, not on 4xx or 3xx", async () => {
    const hook = await makeHook();
    const a = respond(503, 200);
    expect(await deliver(env.DB, hook, "test", {}, opts(a.f))).toMatchObject({ status: "delivered", attempts: 2 });
    expect(a.calls).toHaveLength(2);
    const b = respond(503);
    expect(await deliver(env.DB, hook, "test", {}, opts(b.f))).toMatchObject({ status: "failed", attempts: 2, http_status: 503 });
    const c = respond(302);
    expect(await deliver(env.DB, hook, "test", {}, opts(c.f))).toMatchObject({ status: "failed", attempts: 1, http_status: 302 });
    expect(c.calls).toHaveLength(1);
    const d = respond(404);
    expect(await deliver(env.DB, hook, "test", {}, opts(d.f))).toMatchObject({ status: "failed", attempts: 1 });
    expect(d.calls).toHaveLength(1);
  });

  it("times out", async () => {
    const hook = await makeHook();
    const f = ((_: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const res = await deliver(env.DB, hook, "test", {}, opts(f, budget(1), { timeoutMs: 50 }));
    expect(res).toMatchObject({ status: "failed", error: "timeout", attempts: 1 });
  });

  it("does not retry when the budget is spent after the first fetch", async () => {
    const hook = await makeHook();
    const { f, calls } = respond(500);
    const b = budget(1);
    expect(await deliver(env.DB, hook, "test", {}, opts(f, b))).toMatchObject({ status: "failed", attempts: 1 });
    expect(calls).toHaveLength(1);
    expect(b.remaining).toBe(0);
  });

  it("keeps the last 100 deliveries per webhook", async () => {
    const hook = await makeHook();
    const other = await makeHook();
    const { f } = respond(200);
    const b = budget(1000);
    for (let i = 0; i < WEBHOOK_DELIVERIES_KEPT + 5; i++) await deliver(env.DB, hook, "test", {}, opts(f, b));
    await deliver(env.DB, other, "test", {}, opts(f, b));
    const n = async (id: string) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE webhook_id = ?").bind(id).first<{ n: number }>())!.n;
    expect(await n(hook.id)).toBe(WEBHOOK_DELIVERIES_KEPT);
    expect(await n(other.id)).toBe(1);
  });

  it("skips without fetching when the budget is spent", async () => {
    const hook = await makeHook();
    const { f, calls } = respond(200);
    const res = await deliver(env.DB, hook, "test", {}, opts(f, budget(0)));
    expect(res).toMatchObject({ status: "skipped", attempts: 0 });
    expect(calls).toHaveLength(0);
    expect(await env.DB.prepare("SELECT status FROM webhook_deliveries").first()).toEqual({ status: "skipped" });
  });
});
