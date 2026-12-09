import { env, exports } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import { FAILED_AUTH_LIMIT_PER_MINUTE, FAILED_AUTH_TRACKED_ADDRESSES, MAX_BODY_BYTES, MAX_REFLECTED_CHARS } from "../src/config";
import { addressKey, authRetryAfter, noteAuthFailure, trackedAddresses } from "../src/http/throttle";
import app from "../src/index";
import { AGENT_TOKEN, READ_TOKEN, api, meteredDb, resetDb } from "./helpers";

const err = async (r: Response) => ((await r.json()) as any).error;

beforeEach(resetDb);

async function mkProject(slug = "shop"): Promise<string> {
  const b = (await (await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug, name: slug } })).json()) as any;
  return b.ingest_token.token;
}

/** A request body of `total` bytes of JSON whitespace, sent in chunks with no Content-Length; counts what was pulled. */
function chunkedBody(total: number, chunk = 16384) {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) return controller.close();
      const n = Math.min(chunk, total - pulled);
      controller.enqueue(new Uint8Array(n).fill(0x20));
      pulled += n;
    },
  });
  return { stream, pulled: () => pulled };
}

async function postStream(path: string, token: string, total: number) {
  const body = chunkedBody(total);
  const req = new Request(`https://vigia.test${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: body.stream,
  });
  expect(req.headers.get("content-length")).toBeNull();
  const res = await app.fetch(req, env);
  return { res, pulled: body.pulled() };
}

describe("request bodies are streamed with the byte cap", () => {
  it("a 10 MB chunked ingest body -> 413 after reading about MAX_BODY_BYTES, never the whole body", async () => {
    const tok = await mkProject();
    const { res, pulled } = await postStream("/api/v1/events", tok, 10 * 1024 * 1024);
    expect(res.status).toBe(413);
    expect((await err(res)).code).toBe("payload_too_large");
    expect(pulled).toBeLessThan(MAX_BODY_BYTES + 4 * 16384);
  });

  it("agent routes and /mcp have the same cap", async () => {
    for (const path of ["/api/v1/projects", "/mcp"]) {
      const { res, pulled } = await postStream(path, AGENT_TOKEN, 10 * 1024 * 1024);
      expect(res.status, path).toBe(413);
      // /mcp answers with the MCP SDK's own 413 body; REST with the hub's error shape.
      if (path !== "/mcp") expect((await err(res)).code).toBe("payload_too_large");
      expect(pulled, path).toBeLessThan(MAX_BODY_BYTES + 4 * 16384);
    }
  });

  it("a body of exactly MAX_BODY_BYTES is accepted", async () => {
    const tok = await mkProject();
    const json = JSON.stringify({ service: "web", component: "home", type: "error", message: "edge of the cap" });
    const r = await api("/api/v1/events", { method: "POST", token: tok, rawBody: json + " ".repeat(MAX_BODY_BYTES - json.length), headers: { "content-type": "application/json" } });
    expect(r.status).toBe(202);
  });

  it("an oversized Content-Length is refused before reading", async () => {
    const tok = await mkProject();
    const body = chunkedBody(10 * 1024 * 1024);
    const req = new Request("https://vigia.test/api/v1/events", {
      method: "POST",
      headers: { authorization: `Bearer ${tok}`, "content-length": String(MAX_BODY_BYTES + 1) },
      body: body.stream,
    });
    const res = await app.fetch(req, env);
    expect(res.status).toBe(413);
    expect(body.pulled()).toBeLessThanOrEqual(16384);
  });
});

describe("failed-auth throttle (per isolate, keyed by cf-connecting-ip)", () => {
  let n = 0;
  const freshIp = () => `203.0.113.${++n}`;
  const from = (ip: string, token?: string, path = "/api/v1/projects") =>
    api(path, { token, headers: { "cf-connecting-ip": ip } });

  it(`after ${FAILED_AUTH_LIMIT_PER_MINUTE} failed auths in a minute -> 429 for that address, without touching D1`, async () => {
    const ip = freshIp();
    const failures = [undefined, "wrong-agent-token-0123456789abcdef", "vgi_" + "x".repeat(43), "vgr_" + "y".repeat(43)];
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE; i++) {
      const r = await from(ip, failures[i % failures.length], i % 2 ? "/api/v1/events" : "/api/v1/projects");
      expect([401, 403]).toContain(r.status);
    }
    const blocked = await from(ip, AGENT_TOKEN);
    expect(blocked.status).toBe(429);
    const e = await err(blocked);
    expect(e.code).toBe("too_many_failed_auths");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(e.retry_after_seconds).toBe(Number(blocked.headers.get("retry-after")));

    // An ingest attempt from the throttled address is answered without the token lookup.
    const metered = meteredDb();
    const req = new Request("https://vigia.test/api/v1/events", {
      method: "POST",
      headers: { authorization: "Bearer vgi_" + "z".repeat(43), "cf-connecting-ip": ip },
      body: "{}",
    });
    const r = await app.fetch(req, { ...env, DB: metered.db });
    expect(r.status).toBe(429);
    expect(metered.statements()).toBe(0);
    expect(req.bodyUsed).toBe(false);

    // Other addresses are not affected.
    expect((await from(freshIp(), AGENT_TOKEN)).status).toBe(200);
  });

  it("ingest token failures count too, and successful auths do not", async () => {
    const ip = freshIp();
    const tok = await mkProject();
    for (let i = 0; i < 50; i++) expect((await from(ip, READ_TOKEN)).status).toBe(200);
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE; i++) {
      const r = await api("/api/v1/events", { method: "POST", token: "vgi_" + "q".repeat(43), body: {}, headers: { "cf-connecting-ip": ip } });
      expect(r.status).toBe(401);
    }
    const r = await api("/api/v1/events", {
      method: "POST",
      token: tok,
      body: { service: "web", component: "home", type: "error", message: "x" },
      headers: { "cf-connecting-ip": ip },
    });
    expect(r.status).toBe(429);
  });

  it("the read token on a write is not a failed auth (the token is valid)", async () => {
    const ip = freshIp();
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE + 5; i++) {
      const r = await api("/api/v1/projects", { method: "POST", token: READ_TOKEN, body: {}, headers: { "cf-connecting-ip": ip } });
      expect(r.status).toBe(403);
    }
    expect((await from(ip, AGENT_TOKEN)).status).toBe(200);
  });

  it("the window is the current minute; the next minute starts clean", () => {
    const ip = "198.51.100.1";
    const t0 = Date.UTC(2026, 9, 25, 12, 0, 15);
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE - 1; i++) noteAuthFailure(ip, t0);
    expect(authRetryAfter(ip, t0)).toBe(0);
    noteAuthFailure(ip, t0);
    expect(authRetryAfter(ip, t0)).toBe(45);
    expect(authRetryAfter(ip, t0 + 44_000)).toBe(1);
    expect(authRetryAfter(ip, t0 + 45_000)).toBe(0);
  });

  it("IPv6 addresses share a bucket per /64; IPv4 addresses are keyed one by one", () => {
    const t = Date.UTC(2026, 9, 25, 14, 0, 0);
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE; i++) noteAuthFailure(`2001:db8:a:b::${(i + 1).toString(16)}`, t);
    // Same /64, other spellings: compressed, full, upper case, leading zeros, zone id.
    for (const ip of ["2001:db8:a:b::ffff", "2001:0db8:000a:000b:1:2:3:4", "2001:DB8:A:B:ffff:ffff:ffff:ffff", "2001:db8:a:b::9%eth0"]) {
      expect(authRetryAfter(ip, t), ip).toBe(60);
    }
    for (const ip of ["2001:db8:a:c::1", "2001:db8:a::1", "2001:db8:b:b::1"]) expect(authRetryAfter(ip, t), ip).toBe(0);

    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE; i++) noteAuthFailure("192.0.2.10", t);
    expect(authRetryAfter("192.0.2.10", t)).toBe(60);
    expect(authRetryAfter("192.0.2.11", t)).toBe(0);
    expect(authRetryAfter("::ffff:192.0.2.10", t)).toBe(60); // IPv4-mapped is the IPv4 address
    expect(authRetryAfter("::ffff:192.0.2.11", t)).toBe(0);

    expect(addressKey("2001:db8:a:b::1")).toBe(addressKey("2001:0db8:a:b:ffff::"));
    expect(addressKey("2001:db8:a:b::1")).not.toBe(addressKey("2001:db8:a:c::1"));
    expect(addressKey("::1")).toBe(addressKey("::2"));
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
  });

  it("over HTTP, a throttled /64 refuses its neighbours too", async () => {
    const ipA = `2001:db8:${(++n).toString(16)}:1::1`;
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE; i++) expect((await from(ipA, "wrong-agent-token-0123456789abcdef")).status).toBe(401);
    expect((await from(ipA.replace(/::1$/, "::beef"), AGENT_TOKEN)).status).toBe(429);
    expect((await from(ipA.replace(/:1::1$/, ":2::1"), AGENT_TOKEN)).status).toBe(200);
  });

  it("memory stays bounded however many addresses fail", () => {
    const t = Date.UTC(2026, 9, 25, 13, 0, 0);
    for (let i = 0; i < FAILED_AUTH_TRACKED_ADDRESSES + 500; i++) noteAuthFailure(`10.0.${i >> 8}.${i & 255}`, t);
    expect(trackedAddresses()).toBeLessThanOrEqual(FAILED_AUTH_TRACKED_ADDRESSES);
  });

  it("requests without cf-connecting-ip (only outside Cloudflare) are not throttled", async () => {
    for (let i = 0; i < FAILED_AUTH_LIMIT_PER_MINUTE + 5; i++) expect((await api("/api/v1/projects")).status).toBe(401);
    expect((await api("/api/v1/projects", { token: AGENT_TOKEN })).status).toBe(200);
  });
});

describe(`reflected input in error messages is clipped to ${MAX_REFLECTED_CHARS} chars`, () => {
  const long = "a".repeat(5000);
  const tooLong = "a".repeat(MAX_REFLECTED_CHARS + 1);

  async function expectClipped(r: Response, status: number) {
    expect(r.status).toBe(status);
    const text = await r.text();
    expect(text).not.toContain(tooLong);
    expect(text.length).toBeLessThan(1000);
    expect(text).toContain("a".repeat(MAX_REFLECTED_CHARS - 1));
  }

  it("REST: unknown route, project, token, component, event, window and project mismatch", async () => {
    const tok = await mkProject();
    await expectClipped(await api(`/${long}`), 404);
    await expectClipped(await api(`/api/v1/projects/${long}`, { token: AGENT_TOKEN }), 404);
    await expectClipped(await api(`/api/v1/projects/shop/tokens/${long}`, { method: "DELETE", token: AGENT_TOKEN }), 404);
    await expectClipped(await api(`/api/v1/projects/${long}/components?service=web&component=home`, { method: "DELETE", token: AGENT_TOKEN }), 404);
    await expectClipped(await api(`/api/v1/events/${long}`, { token: AGENT_TOKEN }), 404);
    await expectClipped(await api(`/api/v1/events?since=${long}`, { token: AGENT_TOKEN }), 422);
    await expectClipped(
      await api("/api/v1/events", { method: "POST", token: tok, body: { project: long, service: "web", component: "home", type: "error", message: "x" } }),
      403,
    );
  });

  it("MCP: a 196 KB event id is not echoed back", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("https://vigia.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${AGENT_TOKEN}` } },
      fetch: (url, init) => exports.default.fetch(new Request(url, init)),
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    const result = await client.callTool({ name: "get_event", arguments: { id: "a".repeat(3 * 1024 * 1024 / 16) } });
    const text = (result.content as { text: string }[])[0]!.text;
    expect(result.isError).toBe(true);
    expect(text).not.toContain(tooLong);
    expect(text.length).toBeLessThan(1000);
  });
});
