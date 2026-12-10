import { beforeEach, describe, expect, it } from "vitest";
import src from "../assets/v.js?raw";

const HUB = "https://hub.example.com";
const PAGE = "https://shop.example.com";
const CHROME = [
  "Error: boom",
  `    at doThing (${PAGE}/static/a.js:10:5)`,
  `    at ${PAGE}/static/b.js:20:7`,
  "    at other (https://cdn.example.net/x.js:1:1)",
  `    at async run (${PAGE}/static/c.js:3:9)`,
].join("\n");
const FIREFOX = [`doThing@${PAGE}/static/a.js:10:5`, `@${PAGE}/static/b.js:20:7`, "x@https://cdn.example.net/x.js:1:1"].join("\n");

type Beacon = { url: string; blob: Blob };
type Fetched = { url: string; init: any };
interface Opts {
  beacon?: boolean;
  noFetch?: boolean;
  fetchRes?: () => Promise<any>;
  pause?: string;
  dataset?: Record<string, string>;
  throwStorage?: boolean;
}

function setup(o: Opts = {}) {
  const handlers: Record<string, (e: any) => void> = {};
  const beacons: Beacon[] = [];
  const fetched: Fetched[] = [];
  const store: Record<string, string> = o.pause ? { "vigia-pause": o.pause } : {};
  const localStorage = o.throwStorage
    ? new Proxy({}, { get: () => { throw new Error("denied"); }, set: () => { throw new Error("denied"); } })
    : store;
  const navigator: any = o.beacon === false ? {} : { sendBeacon: (url: string, blob: Blob) => (beacons.push({ url, blob }), true) };
  const fetch = (url: string, init: any) => (fetched.push({ url, init }), o.fetchRes ? o.fetchRes() : Promise.resolve({ status: 204, headers: new Headers() }));
  const document = { currentScript: { src: `${HUB}/v.js`, dataset: { key: "vgb_" + "a".repeat(32), release: "r1", env: "staging", ...o.dataset } } };
  const window = { addEventListener: (t: string, h: (e: any) => void) => { handlers[t] = h; } };
  const location = { origin: PAGE, pathname: "/cart", search: "?secret=1" };
  new Function("window", "document", "navigator", "localStorage", "fetch", "location", src)(window, document, navigator, localStorage, o.noFetch ? undefined : fetch, location);
  return { handlers, beacons, fetched, store, error: handlers.error!, reject: handlers.unhandledrejection! };
}
const fbody = (f: Fetched) => JSON.parse(f.init.body);
const err = (message: string, stack = CHROME, filename = `${PAGE}/static/a.js`) => ({ message, filename, error: { stack } });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("v.js", () => {
  it("is under 3072 bytes", () => {
    expect(new TextEncoder().encode(src).length).toBeLessThan(3072);
  });

  it("sends one request with key, release, env, path without query and Chrome frames, same-origin only", async () => {
    const v = setup();
    v.error(err("boom"));
    expect(v.fetched).toHaveLength(1);
    expect(v.beacons).toHaveLength(0);
    expect(v.fetched[0]!.url).toBe(`${HUB}/api/v1/browser-events`);
    expect(v.fetched[0]!.init.headers).toEqual({ "content-type": "text/plain" });
    expect(fbody(v.fetched[0]!)).toEqual({
      key: "vgb_" + "a".repeat(32),
      message: "boom",
      path: "/cart",
      release: "r1",
      environment: "staging",
      kind: "error",
      frames: [
        { fn: "doThing", file: `${PAGE}/static/a.js`, line: 10, col: 5 },
        { fn: "", file: `${PAGE}/static/b.js`, line: 20, col: 7 },
        { fn: "async run", file: `${PAGE}/static/c.js`, line: 3, col: 9 },
      ],
    });
  });

  it("parses Firefox/Safari frames", async () => {
    const v = setup();
    v.error(err("boom", FIREFOX));
    expect((fbody(v.fetched[0]!)).frames).toEqual([
      { fn: "doThing", file: `${PAGE}/static/a.js`, line: 10, col: 5 },
      { fn: "", file: `${PAGE}/static/b.js`, line: 20, col: 7 },
    ]);
  });

  it("keeps at most 10 frames and cuts the message to 300 chars", async () => {
    const v = setup();
    const stack = Array.from({ length: 15 }, (_, i) => `    at f${i} (${PAGE}/a.js:${i + 1}:1)`).join("\n");
    v.error(err("x".repeat(500), stack));
    const b = fbody(v.fetched[0]!);
    expect(b.frames).toHaveLength(10);
    expect(b.message).toHaveLength(300);
  });

  it("reports unhandled rejections with kind unhandledrejection", async () => {
    const v = setup();
    v.reject({ reason: { message: "nope", stack: CHROME } });
    const b = fbody(v.fetched[0]!);
    expect(b.kind).toBe("unhandledrejection");
    expect(b.message).toBe("nope");
    expect(b.frames).toHaveLength(3);
  });

  it("sends nothing for Script error, cross-origin files, extensions and ResizeObserver", () => {
    const v = setup();
    v.error(err("Script error.", "", ""));
    v.error(err("x", CHROME, "https://cdn.example.net/x.js"));
    v.error(err("x", CHROME, "chrome-extension://abc/content.js"));
    v.error(err("x", CHROME, "moz-extension://abc/content.js"));
    v.error(err("x", CHROME, "safari-extension://abc/content.js"));
    v.error(err("x", "    at f (chrome-extension://abc/c.js:1:1)", ""));
    v.error(err("ResizeObserver loop completed with undelivered notifications."));
    expect(v.fetched).toHaveLength(0);
  });

  it("sends a repeated message + path once per load", () => {
    const v = setup();
    v.error(err("same"));
    v.error(err("same"));
    v.error(err("other"));
    expect(v.fetched).toHaveLength(2);
  });

  it("sends at most 5 per load", () => {
    const v = setup();
    for (let i = 0; i < 9; i++) v.error(err(`m${i}`));
    expect(v.fetched).toHaveLength(5);
  });

  it("does nothing without a key", () => {
    const v = setup({ dataset: { key: "" } });
    v.error?.(err("boom"));
    expect(v.fetched).toHaveLength(0);
  });

  it("prefers fetch even when sendBeacon exists; a 429 with x-vigia-pause stores a deadline and silences the next send", async () => {
    const v = setup({ fetchRes: () => Promise.resolve({ status: 429, headers: new Headers({ "x-vigia-pause": "120" }) }) });
    v.error(err("one"));
    expect(v.fetched).toHaveLength(1);
    expect(v.fetched[0]!.url).toBe(`${HUB}/api/v1/browser-events`);
    expect(v.fetched[0]!.init).toMatchObject({ method: "POST", keepalive: true, mode: "cors", credentials: "omit" });
    expect(JSON.parse(v.fetched[0]!.init.body).message).toBe("one");
    await tick();
    const left = Number(v.store["vigia-pause"]) - Date.now();
    expect(left).toBeGreaterThan(110_000);
    expect(left).toBeLessThanOrEqual(120_000);
    v.error(err("two"));
    expect(v.fetched).toHaveLength(1);
  });

  it("pauses 3600 s on a rejected fetch (a 403 has no CORS header, so the page never sees its status)", async () => {
    for (const res of [() => Promise.reject(new TypeError("Failed to fetch"))]) {
      const v = setup({ fetchRes: res });
      v.error(err("one"));
      await tick();
      const left = Number(v.store["vigia-pause"]) - Date.now();
      expect(left).toBeGreaterThan(3_590_000);
      expect(left).toBeLessThanOrEqual(3_600_000);
    }
  });

  it("does not pause on a 204", async () => {
    const v = setup();
    v.error(err("one"));
    await tick();
    expect(v.store["vigia-pause"]).toBeUndefined();
  });

  it("sends nothing while a stored pause is in the future, and resumes once it passed", () => {
    expect(setup({ pause: String(Date.now() + 60_000) }).error).toBeDefined();
    const paused = setup({ pause: String(Date.now() + 60_000) });
    paused.error(err("a"));
    expect(paused.fetched).toHaveLength(0);
    const over = setup({ pause: String(Date.now() - 1000) });
    over.error(err("a"));
    expect(over.fetched).toHaveLength(1);
  });

  it("never throws into the page, even when storage, beacon or fetch throw", () => {
    const v = setup({ throwStorage: true });
    expect(() => v.error(err("a"))).not.toThrow();
    expect(() => v.error(null)).not.toThrow();
    expect(() => v.error({ get message() { throw new Error("x"); } })).not.toThrow();
    const f = setup({ throwStorage: true, fetchRes: () => Promise.reject(new Error("x")) });
    expect(() => f.error(err("a"))).not.toThrow();
  });

  it("falls back to sendBeacon only when fetch is missing", async () => {
    const v = setup({ noFetch: true });
    v.error(err("one"));
    expect(v.fetched).toHaveLength(0);
    expect(v.beacons).toHaveLength(1);
    expect(v.beacons[0]!.blob.type).toBe("text/plain");
    expect(JSON.parse(await v.beacons[0]!.blob.text()).message).toBe("one");
  });

  it("(a) a failing fetch chain never raises its own unhandledrejection", async () => {
    // headers: null makes the then-handler throw; vitest fails the run on any unhandled rejection
    const v = setup({ fetchRes: () => Promise.resolve({ status: 429, headers: null }) });
    v.error(err("one"));
    await tick();
    await tick();
    expect(v.fetched).toHaveLength(1);
  });

  it("(b) parses Safari/Firefox frames whose function name has spaces", () => {
    const v = setup();
    v.error(err("boom", `global code@${PAGE}/a.js:1:1\nfoo bar@${PAGE}/b.js:2:3`));
    expect(fbody(v.fetched[0]!).frames).toEqual([
      { fn: "global code", file: `${PAGE}/a.js`, line: 1, col: 1 },
      { fn: "foo bar", file: `${PAGE}/b.js`, line: 2, col: 3 },
    ]);
  });

  it("(c) a null or undefined rejection reason sends 'unhandled rejection'", () => {
    const v = setup();
    v.reject({ reason: null });
    expect(fbody(v.fetched[0]!).message).toBe("unhandled rejection");
    const w = setup();
    w.reject({ reason: undefined });
    expect(fbody(w.fetched[0]!).message).toBe("unhandled rejection");
  });

  it("sends 'error' when message and error.message are both empty", () => {
    const v = setup();
    v.error({ message: "", filename: `${PAGE}/static/a.js`, error: { message: "", stack: CHROME } });
    expect(fbody(v.fetched[0]!).message).toBe("error");
  });

  it("(d) strips query and hash from frame file URLs", () => {
    const v = setup();
    v.error(err("boom", `    at f (${PAGE}/a.js?token=secret#x:4:5)\nf@${PAGE}/b.js?v=1:6:7`));
    expect(fbody(v.fetched[0]!).frames).toEqual([
      { fn: "f", file: `${PAGE}/a.js`, line: 4, col: 5 },
      { fn: "f", file: `${PAGE}/b.js`, line: 6, col: 7 },
    ]);
  });
});
