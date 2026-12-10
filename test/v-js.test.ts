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
  new Function("window", "document", "navigator", "localStorage", "fetch", "location", src)(window, document, navigator, localStorage, fetch, location);
  return { handlers, beacons, fetched, store, error: handlers.error!, reject: handlers.unhandledrejection! };
}
const body = async (b: Beacon) => JSON.parse(await b.blob.text());
const err = (message: string, stack = CHROME, filename = `${PAGE}/static/a.js`) => ({ message, filename, error: { stack } });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("v.js", () => {
  it("is under 3072 bytes", () => {
    expect(new TextEncoder().encode(src).length).toBeLessThan(3072);
  });

  it("sends one beacon with key, release, env, path without query and Chrome frames, same-origin only", async () => {
    const v = setup();
    v.error(err("boom"));
    expect(v.beacons).toHaveLength(1);
    expect(v.beacons[0]!.url).toBe(`${HUB}/api/v1/browser-events`);
    expect(v.beacons[0]!.blob.type).toBe("text/plain");
    expect(await body(v.beacons[0]!)).toEqual({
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
    expect((await body(v.beacons[0]!)).frames).toEqual([
      { fn: "doThing", file: `${PAGE}/static/a.js`, line: 10, col: 5 },
      { fn: "", file: `${PAGE}/static/b.js`, line: 20, col: 7 },
    ]);
  });

  it("keeps at most 10 frames and cuts the message to 300 chars", async () => {
    const v = setup();
    const stack = Array.from({ length: 15 }, (_, i) => `    at f${i} (${PAGE}/a.js:${i + 1}:1)`).join("\n");
    v.error(err("x".repeat(500), stack));
    const b = await body(v.beacons[0]!);
    expect(b.frames).toHaveLength(10);
    expect(b.message).toHaveLength(300);
  });

  it("reports unhandled rejections with kind unhandledrejection", async () => {
    const v = setup();
    v.reject({ reason: { message: "nope", stack: CHROME } });
    const b = await body(v.beacons[0]!);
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
    expect(v.beacons).toHaveLength(0);
  });

  it("sends a repeated message + path once per load", () => {
    const v = setup();
    v.error(err("same"));
    v.error(err("same"));
    v.error(err("other"));
    expect(v.beacons).toHaveLength(2);
  });

  it("sends at most 5 per load", () => {
    const v = setup();
    for (let i = 0; i < 9; i++) v.error(err(`m${i}`));
    expect(v.beacons).toHaveLength(5);
  });

  it("does nothing without a key", () => {
    const v = setup({ dataset: { key: "" } });
    v.error?.(err("boom"));
    expect(v.beacons).toHaveLength(0);
  });

  it("falls back to fetch without sendBeacon; a 429 with x-vigia-pause stores a deadline and silences the next send", async () => {
    const v = setup({ beacon: false, fetchRes: () => Promise.resolve({ status: 429, headers: new Headers({ "x-vigia-pause": "120" }) }) });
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

  it("pauses 3600 s on a 403 without header and on a rejected fetch (no CORS header on 403)", async () => {
    for (const res of [() => Promise.resolve({ status: 403, headers: new Headers() }), () => Promise.reject(new TypeError("Failed to fetch"))]) {
      const v = setup({ beacon: false, fetchRes: res });
      v.error(err("one"));
      await tick();
      const left = Number(v.store["vigia-pause"]) - Date.now();
      expect(left).toBeGreaterThan(3_590_000);
      expect(left).toBeLessThanOrEqual(3_600_000);
    }
  });

  it("does not pause on a 204", async () => {
    const v = setup({ beacon: false });
    v.error(err("one"));
    await tick();
    expect(v.store["vigia-pause"]).toBeUndefined();
  });

  it("sends nothing while a stored pause is in the future, and resumes once it passed", () => {
    expect(setup({ pause: String(Date.now() + 60_000) }).error).toBeDefined();
    const paused = setup({ pause: String(Date.now() + 60_000) });
    paused.error(err("a"));
    expect(paused.beacons).toHaveLength(0);
    const over = setup({ pause: String(Date.now() - 1000) });
    over.error(err("a"));
    expect(over.beacons).toHaveLength(1);
  });

  it("never throws into the page, even when storage, beacon or fetch throw", () => {
    const v = setup({ throwStorage: true });
    expect(() => v.error(err("a"))).not.toThrow();
    expect(() => v.error(null)).not.toThrow();
    expect(() => v.error({ get message() { throw new Error("x"); } })).not.toThrow();
    const f = setup({ beacon: false, throwStorage: true, fetchRes: () => Promise.reject(new Error("x")) });
    expect(() => f.error(err("a"))).not.toThrow();
  });
});
