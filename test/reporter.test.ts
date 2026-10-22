import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { REPORTER_TS } from "../src/generated/content";
import {
  MAX_MESSAGE_CHARS,
  MAX_PENDING_SENDS,
  MAX_SENDS_PER_MINUTE,
  MAX_STACK_CHARS,
  configureVigia,
  cutAndRedact,
  flushVigia,
  reportError,
  reportEvent,
} from "../snippets/reporter";
import * as limits from "../src/config";
import { api } from "./helpers";

const realFetch = globalThis.fetch;
const ctx = { service: "web", component: "checkout" };
const reset = () => configureVigia({ url: undefined, token: undefined, waitUntil: undefined, timeoutMs: undefined, log: undefined, environment: undefined, release: undefined });
const hub = { url: "https://hub.test", token: "vgi_x" };
const accepted = () => vi.fn(async () => new Response("{}", { status: 202 }));
const consoleLines = (spy: MockInstance<(...a: unknown[]) => void>) => spy.mock.calls.filter((c) => String(c[0]).startsWith("[vigia] {")).length;

// The reporter keeps per-process state (send window, pause after a 429). Only Date is faked; each test starts
// two days after the latest time any previous test reached, past any pause (<= 24 h) or send window it left.
let clock = Date.parse("2030-01-01T00:00:00Z");
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("reporter snippet", () => {
  let errSpy: MockInstance<(...a: unknown[]) => void>;
  beforeEach(() => {
    reset();
    vi.useFakeTimers({ toFake: ["Date"] });
    clock += 2 * 86_400_000;
    vi.setSystemTime(clock);
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    clock = Math.max(clock, Date.now());
    vi.useRealTimers();
    globalThis.fetch = realFetch;
    errSpy.mockRestore();
  });

  it("returns a ref and logs even without a hub configured, with no network", async () => {
    const f = vi.fn();
    globalThis.fetch = f as never;
    const ref = reportError(new Error("boom"), ctx);
    await flushVigia();
    expect(ref).toMatch(/^[0-9a-f]{8}$/);
    expect(f).not.toHaveBeenCalled();
    const line = errSpy.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith("[vigia] {"))!;
    expect(JSON.parse(line.slice(8))).toMatchObject({ ref, service: "web", component: "checkout", severity: "error", message: "boom" });
  });

  it("does not log when log is false", () => {
    configureVigia({ log: false });
    reportError(new Error("quiet"), ctx);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("posts a redacted event to {url}/api/v1/events with the bearer token", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x", environment: "production", release: "r1" });
    const metadata = { path: "/x", password: "hunter2", documento: 30123456, "ana@example.com": 1 };
    const ref = reportError(new Error("failed for ana@example.com"), { ...ctx, severity: "critical", metadata });
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hub.test/api/v1/events");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer vgi_x");
    const body = JSON.parse(init.body as string);
    expect(body.message).toContain("[email]");
    expect(body.message).not.toContain("ana@example.com");
    expect(body).toMatchObject({ ref, service: "web", component: "checkout", type: "error", severity: "critical", environment: "production", release: "r1" });
    expect(body.metadata).toEqual({ path: "/x", password: "[redacted]", documento: "[num]", "[email]": 1 });
    expect(typeof body.stack).toBe("string");
  });

  it("reports non-2xx and failures on the console without throwing", async () => {
    configureVigia({ url: "https://hub.test", token: "vgi_x" });
    globalThis.fetch = vi.fn(async () => new Response("no", { status: 401 })) as never;
    reportError(new Error("a"), ctx);
    await flushVigia();
    expect(errSpy).toHaveBeenCalledWith("[vigia] hub responded 401");
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("net");
    }) as never;
    reportError(new Error("b"), ctx);
    await flushVigia();
    expect(errSpy).toHaveBeenCalledWith("[vigia] send failed: TypeError");
  });

  it("reports the same error object once", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x" });
    const e = new Error("dup");
    const r1 = reportError(e, ctx);
    const r2 = reportError(e, ctx);
    await flushVigia();
    expect(r2).toBe(r1);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("uses a caller-supplied ref for the event, the return value and dedupe; ignores a bad one", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x" });
    const e = new Error("own ref");
    expect(reportError(e, { ...ctx, ref: "a1b2c3d4" })).toBe("a1b2c3d4");
    expect(reportError(e, ctx)).toBe("a1b2c3d4");
    expect(reportEvent({ service: "web", component: "x", message: "m", ref: "job_42-x" })).toBe("job_42-x");
    const bad = reportError(new Error("bad ref"), { ...ctx, ref: "bad ref!" });
    expect(bad).toMatch(/^[0-9a-f]{8}$/);
    await flushVigia();
    const bodies = f.mock.calls.map((c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string));
    expect(bodies.map((b) => b.ref)).toEqual(["a1b2c3d4", "job_42-x", bad]);
  });

  it("prefers mensajeReporte over message, and handles non-Error values", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x" });
    const e = Object.assign(new Error("raw"), { mensajeReporte: "friendly" });
    reportError(e, ctx);
    reportError("just a string", ctx);
    reportError({ a: 1 }, ctx);
    await flushVigia();
    const msgs = f.mock.calls.map((c) => JSON.parse(((c as unknown[])[1] as RequestInit).body as string).message);
    expect(msgs).toEqual(["friendly", "just a string", "Non-Error thrown: object"]);
  });

  it("hands the send to waitUntil and falls back when waitUntil throws", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    const wu = vi.fn();
    configureVigia({ url: "https://hub.test", token: "vgi_x", waitUntil: wu });
    reportError(new Error("one"), ctx);
    expect(wu).toHaveBeenCalledTimes(1);
    expect(wu.mock.calls[0][0]).toBeInstanceOf(Promise);
    configureVigia({
      waitUntil: () => {
        throw new Error("no ctx");
      },
    });
    expect(() => reportError(new Error("two"), ctx)).not.toThrow();
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("reportEvent sends logs with their type", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x" });
    reportEvent({ ...ctx, message: "hello", type: "log" });
    await flushVigia();
    const body = JSON.parse(((f.mock.calls[0] as unknown[])[1] as RequestInit).body as string);
    expect(body).toMatchObject({ type: "log", severity: "info", message: "hello" });
  });

  it("never throws or hangs when the hub hangs", async () => {
    globalThis.fetch = vi.fn((_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new DOMException("t", "TimeoutError"))))) as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x", timeoutMs: 50 });
    const t0 = performance.now();
    expect(() => reportError(new Error("boom"), { service: "web", component: "x" })).not.toThrow();
    await flushVigia();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(errSpy).toHaveBeenCalledWith("[vigia] send failed: TimeoutError");
  });

  it("settles a send and flushVigia() within timeoutMs + 100 ms even when fetch ignores the abort and never settles", async () => {
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    configureVigia({ ...hub, timeoutMs: 50 });
    const t0 = performance.now();
    reportError(new Error("boom"), ctx);
    await flushVigia();
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(50);
    expect(elapsed).toBeLessThan(50 + 100 + 150); // + scheduling slack
    expect(errSpy).toHaveBeenCalledWith("[vigia] send failed: TimeoutError");
  });

  it("clears its deadline timer once a send settles", async () => {
    globalThis.fetch = accepted() as never;
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    configureVigia(hub);
    reportError(new Error("fast"), ctx);
    await flushVigia();
    const timers = set.mock.results.map((r) => r.value);
    expect(timers.length).toBeGreaterThan(0);
    expect(clear.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(timers));
    set.mockRestore();
    clear.mockRestore();
  });

  it("pauses after a 429 for the Retry-After seconds; paused events only get their console line", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 429, headers: { "retry-after": "30" } }));
    globalThis.fetch = f as never;
    configureVigia(hub);
    reportError(new Error("a"), ctx);
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[vigia\] hub responded 429/));
    advance(29_999);
    reportError(new Error("b"), ctx);
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(1);
    expect(consoleLines(errSpy)).toBe(2);
    advance(1);
    reportError(new Error("c"), ctx);
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("pauses 60 s when Retry-After is missing or invalid, and at most 24 h", async () => {
    configureVigia(hub);
    for (const [header, pause] of [[null, 60_000], ["soon", 60_000], ["-5", 60_000], ["999999999", 86_400_000]] as const) {
      advance(2 * 86_400_000);
      const f = vi.fn(async () => new Response("{}", { status: 429, headers: header === null ? {} : { "retry-after": header } }));
      globalThis.fetch = f as never;
      reportError(new Error("first"), ctx);
      await flushVigia();
      advance(pause - 1);
      reportError(new Error("paused"), ctx);
      await flushVigia();
      expect(f, String(header)).toHaveBeenCalledTimes(1);
      advance(1);
      reportError(new Error("resumed"), ctx);
      await flushVigia();
      expect(f, String(header)).toHaveBeenCalledTimes(2);
    }
  });

  it("sends at most 30 events per minute per process; the rest only get their console line", async () => {
    const f = accepted();
    globalThis.fetch = f as never;
    configureVigia(hub);
    for (let i = 0; i < MAX_SENDS_PER_MINUTE + 10; i++) reportError(new Error(`e${i}`), ctx);
    await flushVigia();
    expect(MAX_SENDS_PER_MINUTE).toBe(30);
    expect(f).toHaveBeenCalledTimes(MAX_SENDS_PER_MINUTE);
    expect(consoleLines(errSpy)).toBe(MAX_SENDS_PER_MINUTE + 10);
    advance(59_999);
    reportError(new Error("same minute"), ctx);
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(MAX_SENDS_PER_MINUTE);
    advance(1);
    reportError(new Error("next minute"), ctx);
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(MAX_SENDS_PER_MINUTE + 1);
  });

  it("never throws on hostile input", () => {
    const hostile = { get message(): string { throw new Error("getter"); } };
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => reportError(hostile, ctx)).not.toThrow();
    expect(() => reportError(new Error("x"), { ...ctx, metadata: cyc })).not.toThrow();
    expect(() => reportError(null, ctx)).not.toThrow();
  });

  it("cutAndRedact masks an email straddling the cut and never leaves half a surrogate", () => {
    const text = "a".repeat(1020) + " bob.smith@example.com";
    const out = cutAndRedact(text, 1024);
    expect(out).not.toContain("bob");
    expect(out.length).toBeLessThanOrEqual(1024);
    expect(cutAndRedact("ab\u{1F600}", 3)).toBe("ab");
  });

  it("the served snippet is the tested file", async () => {
    expect(await (await api("/snippets/reporter.ts")).text()).toBe(REPORTER_TS);
    expect(REPORTER_TS.split("\n")[0]).toBe("// Vigía reporter, version 2. Copy this file verbatim into your app (Node, Edge, Deno). Zero imports.");
    expect(REPORTER_TS).toContain("export function reportError");
    expect(REPORTER_TS).not.toMatch(/^\s*import\s/m);
  });

  it("tolerates a waitUntil that rejects, and still sends", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    configureVigia({
      url: "https://hub.test",
      token: "vgi_x",
      waitUntil: async () => {
        throw new Error("x");
      },
    });
    reportError(new Error("a"), ctx);
    await flushVigia();
    await new Promise((r) => setTimeout(r, 0));
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("caps in-flight sends and recovers after flush", async () => {
    globalThis.fetch = vi.fn((_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new DOMException("t", "TimeoutError"))))) as never;
    configureVigia({ url: "https://hub.test", token: "vgi_x", timeoutMs: 30 });
    for (let i = 0; i < 30; i++) reportError(new Error(`e${i}`), ctx);
    advance(60_000); // a new send window while the first 30 are still in flight
    for (let i = 30; i < 60; i++) reportError(new Error(`e${i}`), ctx);
    expect(globalThis.fetch).toHaveBeenCalledTimes(MAX_PENDING_SENDS);
    expect(consoleLines(errSpy)).toBe(60);
    await flushVigia();
    const f = vi.fn(async () => new Response("{}", { status: 202 }));
    globalThis.fetch = f as never;
    advance(60_000);
    reportError(new Error("again"), ctx);
    await flushVigia();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("returns the same ref for a repeated error even when delivery threw", () => {
    const meta = {
      get bad(): string {
        throw new Error("getter");
      },
    };
    const e = new Error("x");
    const r1 = reportError(e, { ...ctx, metadata: meta });
    expect(r1).toMatch(/^[0-9a-f]{8}$/);
    expect(reportError(e, ctx)).toBe(r1);
  });

  it("keeps its length limits in sync with the hub", () => {
    expect(MAX_MESSAGE_CHARS).toBe(limits.MAX_MESSAGE_CHARS);
    expect(MAX_STACK_CHARS).toBe(limits.MAX_STACK_CHARS);
  });
});
