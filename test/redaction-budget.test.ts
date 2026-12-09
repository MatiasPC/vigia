import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_BATCH_EVENTS,
  MAX_BODY_BYTES,
  MAX_ENVIRONMENT_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_RAW_NAME_CHARS,
  MAX_REDACT_CHARS_PER_REQUEST,
  MAX_RELEASE_CHARS,
  MAX_STACK_CHARS,
  REDACT_LOOKAHEAD_CHARS,
} from "../src/config";
import { normalizeEventName } from "../src/lib/names";
import { EventIn, type EventInput } from "../src/schemas";
import { fairShares, fitRedactionBudget } from "../src/services/redaction-budget";
import { redactEvent } from "../src/services/ingest";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

/**
 * Chars the redactor scans while `fn` runs, measured independently of the budget's own cost model: every text the
 * redactor masks goes through the email regex first (the only regex with "@" in it), so this counts its input.
 */
function scanned(fn: () => void): number {
  const proto = String.prototype as unknown as { replace: (...args: unknown[]) => string };
  const original = proto.replace;
  let total = 0;
  proto.replace = function (this: string, pattern: unknown, replacement: unknown) {
    if (pattern instanceof RegExp && pattern.source.includes("@")) total += this.length;
    return original.call(this, pattern, replacement);
  };
  try {
    fn();
  } finally {
    proto.replace = original;
  }
  return total;
}
const redactorInput = (events: EventInput[]) => scanned(() => fitRedactionBudget(events).forEach(redactEvent));

/** The same count around an async call (an ingest request through the real route). */
async function scannedAsync(fn: () => Promise<unknown>): Promise<number> {
  const proto = String.prototype as unknown as { replace: (...args: unknown[]) => string };
  const original = proto.replace;
  let total = 0;
  proto.replace = function (this: string, pattern: unknown, replacement: unknown) {
    if (pattern instanceof RegExp && pattern.source.includes("@")) total += this.length;
    return original.call(this, pattern, replacement);
  };
  try {
    await fn();
  } finally {
    proto.replace = original;
  }
  return total;
}

// The audit's worst case for the email regex: 63 chars, "@", 255 chars and no TLD, repeated.
const EVIL = ("a".repeat(63) + "@" + "b".repeat(255) + " ").repeat(60);
const evil = (n: number) => EVIL.repeat(Math.ceil(n / EVIL.length)).slice(0, n);
const ev = (extra: Partial<Record<string, unknown>> = {}): EventInput =>
  EventIn.parse({ service: "web", component: "home", type: "error", message: "Something failed", ...extra });
const bodyBytes = (events: EventInput[]) => new TextEncoder().encode(JSON.stringify(events)).byteLength;

describe("redaction budget per request", () => {
  it(`a full batch of the longest names, messages, environments and releases fits on its own (so they are never cut)`, () => {
    const fixed =
      MAX_BATCH_EVENTS * (2 * MAX_RAW_NAME_CHARS + MAX_MESSAGE_CHARS + MAX_ENVIRONMENT_CHARS + MAX_RELEASE_CHARS + 3 * REDACT_LOOKAHEAD_CHARS);
    expect(fixed).toBe(129600);
    expect(fixed).toBeLessThan(MAX_REDACT_CHARS_PER_REQUEST);
    expect(MAX_REDACT_CHARS_PER_REQUEST).toBe(131072);
  });

  it(`names are normalized from their first ${MAX_RAW_NAME_CHARS} chars only`, () => {
    expect(MAX_RAW_NAME_CHARS).toBe(256);
    const long = "web-" + "x".repeat(400);
    expect(normalizeEventName(long)).toBe(normalizeEventName(long.slice(0, MAX_RAW_NAME_CHARS)));
    expect(scanned(() => normalizeEventName(evil(5000)))).toBeLessThanOrEqual(MAX_RAW_NAME_CHARS);
  });

  it("chars already read for names come out of the budget", () => {
    const events = Array.from({ length: 10 }, () => ev({ stack: evil(MAX_STACK_CHARS) }));
    const withoutNames = fitRedactionBudget(events).reduce((n, e) => n + e.stack!.length, 0);
    const withNames = fitRedactionBudget(events, 20000).reduce((n, e) => n + e.stack!.length, 0);
    expect(withoutNames - withNames).toBeGreaterThanOrEqual(19990);
  });

  it("a request under the budget is left untouched", () => {
    const events = Array.from({ length: 10 }, (_, i) =>
      ev({ message: `boom ${i}`, stack: "Error: boom\n    at x (a.ts:1:1)\n".repeat(60), metadata: { path: "/api/x", attempt: i, nested: { a: [1, 2, 3] } } }),
    );
    expect(fitRedactionBudget(events)).toEqual(events);
  });

  it("stacks are cut first and fairly; messages, environments and releases never", () => {
    const events = [
      ev({ message: "short stack", stack: "Error: tiny\n    at y (b.ts:2:2)" }),
      ...Array.from({ length: 14 }, (_, i) =>
        ev({ message: `big ${i} ` + "m".repeat(1000), environment: "production", release: "abc1234", stack: evil(MAX_STACK_CHARS), metadata: { path: "/x" } }),
      ),
    ];
    expect(bodyBytes(events)).toBeLessThan(MAX_BODY_BYTES);
    const fitted = fitRedactionBudget(events);
    expect(fitted[0]).toEqual(events[0]); // a small demand is met in full
    const cut = fitted.slice(1).map((e) => e.stack!.length);
    expect(new Set(cut).size).toBe(1); // the big ones share equally
    expect(cut[0]).toBeLessThan(MAX_STACK_CHARS);
    expect(cut[0]).toBeGreaterThan(4000);
    fitted.forEach((e, i) => {
      expect(e.message).toBe(events[i]!.message);
      expect(e.environment).toBe(events[i]!.environment);
      expect(e.release).toBe(events[i]!.release);
      expect(e.metadata).toEqual(events[i]!.metadata);
    });
    expect(redactorInput(events)).toBeLessThanOrEqual(MAX_REDACT_CHARS_PER_REQUEST);
  });

  it("metadata loses its trailing entries only once the stacks are gone, and says so with _truncated", () => {
    const metadata = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`key_${i}`, evil(300)]));
    const events = Array.from({ length: 6 }, (_, i) => ev({ message: `m${i}`, stack: evil(4000), metadata }));
    expect(bodyBytes(events)).toBeLessThan(MAX_BODY_BYTES);
    const fitted = fitRedactionBudget(events);
    for (const e of fitted) {
      // Stacks keep only what the metadata trim left over: less than one metadata entry (key + 620 chars) each.
      expect(e.stack?.length ?? 0).toBeLessThan(630);
      const keys = Object.keys(e.metadata!);
      expect(e.metadata!._truncated).toBe(true);
      expect(keys.length).toBeLessThan(121);
      expect(keys.length).toBeGreaterThan(40);
      expect(keys.slice(0, -1)).toEqual(Object.keys(metadata).slice(0, keys.length - 1)); // leading entries, in order
    }
    expect(redactorInput(events)).toBeLessThanOrEqual(MAX_REDACT_CHARS_PER_REQUEST);
  });

  it("what trimmed metadata does not use goes to the stacks", () => {
    // Fixed fields take 104 000 chars; each metadata entry is too big for its share, so only the marker stays.
    const events = Array.from({ length: MAX_BATCH_EVENTS }, () =>
      ev({ message: evil(1344), environment: evil(352), release: evil(384), stack: evil(1000), metadata: { only: evil(2000), b: { c: evil(620) } } }),
    );
    const fitted = fitRedactionBudget(events);
    for (const e of fitted) {
      expect(e.metadata).toEqual({ _truncated: true });
      expect(e.stack!.length).toBeGreaterThan(400);
    }
    expect(redactorInput(events)).toBeLessThanOrEqual(MAX_REDACT_CHARS_PER_REQUEST);
  });

  it("adversarial requests (stacks, flat, nested and mixed metadata) never make the redactor read more than the budget", () => {
    const shapes: Record<string, EventInput[]> = {
      stacks: Array.from({ length: 14 }, () => ev({ message: evil(1024), stack: evil(MAX_STACK_CHARS) })),
      flatMetadata: Array.from({ length: 1 }, () =>
        ev({ metadata: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [evil(384) + i, evil(620)])) }),
      ),
      nestedMetadata: Array.from({ length: 3 }, () =>
        ev({ metadata: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, { a: evil(400), b: [evil(300)] }])) }),
      ),
      fullBatch: Array.from({ length: MAX_BATCH_EVENTS }, () =>
        ev({ message: evil(1400), environment: evil(400), release: evil(400), stack: evil(1500), metadata: { a: evil(700), b: { c: evil(700) } } }),
      ),
    };
    for (const [name, events] of Object.entries(shapes)) {
      expect(bodyBytes(events), name).toBeLessThan(MAX_BODY_BYTES);
      const unbudgeted = scanned(() => events.forEach(redactEvent));
      const budgeted = redactorInput(events);
      expect(unbudgeted, name).toBeGreaterThan(MAX_REDACT_CHARS_PER_REQUEST); // the shape really is over budget
      expect(budgeted, name).toBeLessThanOrEqual(MAX_REDACT_CHARS_PER_REQUEST);
    }
  });

  it("fairShares meets small demands in full and splits the rest equally", () => {
    expect(fairShares([10, 100, 1000], 500)).toEqual([10, 100, 390]);
    expect(fairShares([1000, 10, 1000], 510)).toEqual([250, 10, 250]);
    expect(fairShares([5, 5], 100)).toEqual([5, 5]);
    expect(fairShares([5, 5], 0)).toEqual([0, 0]);
    expect(fairShares([5, 5], -3)).toEqual([0, 0]);
  });
});

describe("redaction budget on the ingest route", () => {
  beforeEach(resetDb);

  it("the cap is total: whatever a request holds, the redactor reads at most the budget (names included)", async () => {
    const shapes: Record<string, unknown[]> = {
      // The review's shape: longest names and fixed fields, stacks to fill the rest.
      namesAndFixed: Array.from({ length: MAX_BATCH_EVENTS }, () => ({
        service: evil(512), component: evil(512), type: "error", message: evil(1344), environment: evil(352), release: evil(384), stack: evil(1200),
      })),
      namesAndMetadata: Array.from({ length: MAX_BATCH_EVENTS }, () => ({
        service: evil(600), component: evil(600), type: "error", message: evil(1344), metadata: { a: evil(620), b: { c: evil(620) } },
      })),
      stacks: Array.from({ length: 14 }, () => ({ service: evil(300), component: "home", type: "error", message: evil(1024), stack: evil(MAX_STACK_CHARS) })),
    };
    let n = 0;
    for (const [name, batch] of Object.entries(shapes)) {
      const created = (await (await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug: `shape-${++n}`, name } })).json()) as any;
      const body = JSON.stringify(batch);
      expect(new TextEncoder().encode(body).byteLength, name).toBeLessThanOrEqual(MAX_BODY_BYTES);
      let status = 0;
      const read = await scannedAsync(async () => {
        status = (await api("/api/v1/events", { method: "POST", token: created.ingest_token.token, rawBody: body, headers: { "content-type": "application/json" } })).status;
      });
      expect(status, name).toBe(202);
      expect(read, name).toBeLessThanOrEqual(MAX_REDACT_CHARS_PER_REQUEST);
      expect(read, name).toBeGreaterThan(MAX_REDACT_CHARS_PER_REQUEST * 0.9); // the shape really fills the budget
    }
  });

  it("a batch of 15 events with 16 KB stacks is stored with its stacks cut and its messages whole", async () => {
    const created = (await (await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug: "shop", name: "Shop" } })).json()) as any;
    const batch = Array.from({ length: 15 }, (_, i) => ({
      service: "web",
      component: "home",
      type: "error",
      message: `failure number ${i}`,
      stack: `Error: failure number ${i}\n` + "    at handler (app/route.ts:10:5)\n".repeat(460),
    }));
    const r = await api("/api/v1/events", { method: "POST", token: created.ingest_token.token, body: batch });
    expect(r.status).toBe(202);
    const rows = (await env.DB.prepare("SELECT message, stack FROM events ORDER BY message").all<{ message: string; stack: string }>()).results;
    expect(rows).toHaveLength(15);
    expect(rows.map((x) => x.message).sort()).toEqual(batch.map((b) => b.message).sort());
    const total = rows.reduce((n, x) => n + x.stack.length, 0);
    expect(total).toBeLessThanOrEqual(MAX_REDACT_CHARS_PER_REQUEST);
    expect(Math.min(...rows.map((x) => x.stack.length))).toBeGreaterThan(4000);
  });
});
