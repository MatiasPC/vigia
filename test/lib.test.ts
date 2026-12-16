import { describe, expect, it } from "vitest";
import { ApiError } from "../src/http/errors";
import { fingerprint, normalizeMessage } from "../src/lib/fingerprint";
import { MAX_METADATA_BYTES } from "../src/config";
import { cleanMetadata, redactText } from "../src/lib/redact";
import { MAX_META_BYTES, MAX_VALUE_CHARS } from "../snippets/reporter";
import { generateIngestToken, newId, safeEqual, sha256Hex, shortRef } from "../src/lib/tokens";
import { normalizeEventName } from "../src/lib/names";
import { hourBucket, minuteBucket, parseWindow } from "../src/lib/time";

describe("redaction performance and limits", () => {
  // A shared CI runner can deschedule a single sample. Keep the same time
  // budgets and require a majority of independent runs to meet them.
  const medianMs = (fn: () => unknown) => {
    const samples = Array.from({ length: 5 }, () => {
      const start = performance.now();
      fn();
      return performance.now() - start;
    });
    return samples.sort((a, b) => a - b)[2]!;
  };

  it("redacts 100 KB inputs within the latency budget", () => {
    const base64ish = Array.from({ length: 100_000 }, (_, i) => "abcdefghijklmnopqrstuvwxyz0123456789+/="[(i * 7) % 39]).join("");
    expect(medianMs(() => redactText("x".repeat(100_000)))).toBeLessThan(50);
    expect(medianMs(() => redactText(base64ish))).toBeLessThan(50);
  });

  it("handles 100 KB of dates without recursion or slowness", () => {
    const dates = "2000-01-01 ".repeat(9_300);
    let out = "";
    expect(medianMs(() => (out = redactText(dates)))).toBeLessThan(50);
    expect(out).toBe(dates);
    expect(redactText("2026-10-20 5491155551234")).toBe("2026-10-20 [num]");
  });

  it("bounds metadata work and value size", () => {
    const big = "2000-01-01 ".repeat(18_000);
    let m: Record<string, unknown> = {};
    expect(medianMs(() => (m = cleanMetadata({ blob: big, nested: { deep: "x@y ".repeat(40_000) }, arr: Array.from({ length: 50_000 }, () => "1") })))).toBeLessThan(100);
    expect((m.blob as string).length).toBeLessThanOrEqual(MAX_VALUE_CHARS);
  });

  it("keeps the reporter's metadata limits equal to the hub's", () => {
    expect(MAX_META_BYTES).toBe(MAX_METADATA_BYTES);
    expect(MAX_VALUE_CHARS).toBe(300);
  });
});

describe("redaction", () => {
  it("redacts emails and digit runs but keeps scoped packages and dates", () => {
    expect(redactText("mail juan.perez@gmail.com tel +54 9 221 555-1234 dni 30.123.456")).toBe(
      "mail [email] tel [num] dni [num]",
    );
    expect(redactText("at f (/app/node_modules/@supabase/auth-js/dist/main.js:12:7)")).toContain("@supabase/auth-js");
    expect(redactText("failed at 2026-10-20T16:09:42Z")).toBe("failed at 2026-10-20T16:09:42Z");
  });

  it("cleans metadata", () => {
    expect(
      cleanMetadata({
        phone: "1",
        wa_id: "5492215551234",
        waMessageId: "wamid.HBgN5492215551234",
        path: "/x",
        n: 3,
        nested: { email: "a@b.co" },
      }),
    ).toEqual({
      phone: "[redacted]",
      wa_id: "[redacted]",
      waMessageId: "wamid.HBgN5492215551234",
      path: "/x",
      n: 3,
      nested: '{"email":"[redacted]"}',
    });
    expect(cleanMetadata("nope")).toEqual({});
    expect(cleanMetadata(null)).toEqual({});
    expect(cleanMetadata({ a: undefined, b: null, c: true })).toEqual({ b: null, c: true });
  });

  it("masks sensitive keys inside nested values", () => {
    const m = cleanMetadata({ headers: { authorization: "Bearer abc", password: "hunter2", ok: "fine" }, list: [{ phone: "221 555" }] });
    expect(m.headers).toBe('{"authorization":"[redacted]","password":"[redacted]","ok":"fine"}');
    expect(m.list).toBe('[{"phone":"[redacted]"}]');
  });

  it("keeps the date but redacts digits after it", () => {
    expect(redactText("2026-10-20 5491155551234")).toBe("2026-10-20 [num]");
  });

  it("anchors the id-like key exemption", () => {
    expect(cleanMetadata({ paid: "5491155551234", valid: "5491155551234", android: "5491155551234" })).toEqual({
      paid: "[num]",
      valid: "[num]",
      android: "[num]",
    });
    expect(cleanMetadata({ user_id: "5491155551234", fbtraceId: "5491155551234", id: "5491155551234" })).toEqual({
      user_id: "5491155551234",
      fbtraceId: "5491155551234",
      id: "5491155551234",
    });
  });

  it("masks a number like its string form, unless the key is identifier-like", () => {
    expect(cleanMetadata({ documento: 30123456, tel: 5491155551234, whatsapp: 5491155551234, n: 3, ratio: 0.25, user_id: 5491155551234 })).toEqual({
      documento: "[num]",
      tel: "[num]",
      whatsapp: "[num]",
      n: 3,
      ratio: 0.25,
      user_id: 5491155551234,
    });
    expect(cleanMetadata({ balance: -5491155551234 })).toEqual({ balance: "-[num]" });
  });

  it("redacts and clips metadata keys", () => {
    expect(cleanMetadata({ "juan.perez@gmail.com": "x", "5491155551234": "sent", ["k".repeat(100)]: 1 })).toEqual({
      "[email]": "x",
      "[num]": "sent",
      ["k".repeat(64)]: 1,
    });
    const straddling = cleanMetadata({ ["x".repeat(60) + " juan@gmail.com"]: 1 });
    expect(Object.keys(straddling)[0]).toHaveLength(64);
    expect(Object.keys(straddling)[0]).not.toContain("juan");
    expect(cleanMetadata({ "email:juan@gmail.com": "juan@gmail.com" })).toEqual({ "email:[email]": "[redacted]" });
  });

  it("caps metadata size and string length", () => {
    const big = cleanMetadata(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "x".repeat(300)])));
    expect(JSON.stringify(big).length).toBeLessThanOrEqual(4096);
    expect(big._truncated).toBe(true);
    expect((cleanMetadata({ s: "y".repeat(1000) }).s as string).length).toBe(300);
  });
});

describe("fingerprint", () => {
  it("normalizes volatile parts", () => {
    expect(normalizeMessage("Lead 3f2a9c1e-1111-2222-3333-444455556666 failed after 1200 ms (a1b2c3d4e5)")).toBe(
      "Lead <uuid> failed after <n> ms (<hex>)",
    );
    expect(normalizeMessage("  connection   refused  ")).toBe("connection refused");
  });

  it("collapses opaque ids, also after redaction masked part of them", () => {
    // Real D1 errors: redaction leaves "[num]" in the middle of the reference.
    const refs = ["e_fPYqxG_9b[num]fab8f6ea9d13736c56", "e_fPYqxG_fbdada2ed5e94d3a8d[num]f5b70c", "e_fPYqxG_b1a2c3e4ecbaf5bc6d7"];
    for (const ref of refs) {
      expect(normalizeMessage(`D1_ERROR: internal error; reference = ${ref}`)).toBe("D<n>_ERROR: internal error; reference = <id>");
    }
  });

  it("keeps identifiers that tell errors apart", () => {
    expect(normalizeMessage("SQLITE_CONSTRAINT_FOREIGNKEY in table_2_appointments")).toBe("SQLITE_CONSTRAINT_FOREIGNKEY in table_<n>_appointments");
    expect(normalizeMessage("whatsapp send failed: HTTP 401 code 190")).toBe("whatsapp send failed: HTTP <n> code <n>");
    expect(normalizeMessage("getUserByEmailV2WithFallback is not a function")).toBe("getUserByEmailV<n>WithFallback is not a function");
  });

  it("is stable across volatile values and sensitive to identity", async () => {
    const base = { projectId: "prj_1", environment: "production", service: "bot", component: "send", type: "error" };
    expect(await fingerprint({ ...base, message: "timeout after 1200 ms" })).toBe(
      await fingerprint({ ...base, message: "timeout after 900 ms" }),
    );
    expect(await fingerprint({ ...base, message: "x" })).not.toBe(
      await fingerprint({ ...base, environment: "development", message: "x" }),
    );
    expect(await fingerprint({ ...base, message: "x" })).toMatch(/^[0-9a-f]{16}$/);
    expect(await fingerprint({ ...base, environment: null, message: "x" })).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("time", () => {
  const now = new Date("2026-10-20T12:00:00Z");
  it("parses windows", () => {
    expect(parseWindow("24h", undefined, now)).toEqual({
      since: "2026-10-19T12:00:00.000Z",
      until: "2026-10-20T12:00:00.000Z",
      hours: 24,
    });
    expect(parseWindow(undefined, undefined, now).hours).toBe(24);
    expect(parseWindow("7d", undefined, now).hours).toBe(168);
    expect(parseWindow("30m", undefined, now).since).toBe("2026-10-20T11:30:00.000Z");
    expect(parseWindow("2026-10-20T00:00:00Z", undefined, now).hours).toBe(12);
  });
  it("rejects invalid windows", () => {
    expect(() => parseWindow("yesterday")).toThrow(ApiError);
    expect(() => parseWindow("91d", undefined, now)).toThrow(ApiError);
    expect(() => parseWindow("99999999999d", undefined, now)).toThrow(ApiError);
    expect(() => parseWindow("24h", "99999999999d", now)).toThrow(ApiError);
    try {
      parseWindow("24h", "nonsense", now);
      expect.unreachable();
    } catch (e) {
      expect((e as ApiError).status).toBe(422);
      expect((e as ApiError).code).toBe("invalid_field");
      expect((e as ApiError).extra?.field).toBe("until");
      expect((e as ApiError).message).toContain('"7d"');
    }
  });
  it("buckets", () => {
    expect(hourBucket("2026-10-20T16:09:42.000Z")).toBe("2026-10-20T16");
    expect(minuteBucket("2026-10-20T16:09:42.000Z")).toBe("2026-10-20T16:09");
  });
});

describe("tokens", () => {
  it("generates ids and tokens", async () => {
    expect(generateIngestToken()).toMatch(/^vgi_[A-Za-z0-9_-]{43}$/);
    expect(newId("prj")).toMatch(/^prj_[0-9a-f]{32}$/);
    expect(shortRef()).toMatch(/^[0-9a-f]{8}$/);
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await safeEqual("abc", "abc")).toBe(true);
    expect(await safeEqual("abc", "abd")).toBe(false);
  });
});

describe("normalizeEventName", () => {
  it("turns route patterns and odd characters into a valid name", () => {
    expect(normalizeEventName("render:/leads/[id]")).toBe("render:/leads/:id");
    expect(normalizeEventName("route:/api/(app)/x/[...slug]")).toBe("route:/api/x/:slug");
    expect(normalizeEventName("page:/docs/[[...path]]")).toBe("page:/docs/:path");
    expect(normalizeEventName("x:/(app)/leads")).toBe("x:/leads");
    expect(normalizeEventName("/(app)/leads")).toBe("leads"); // leading junk is stripped last
    expect(normalizeEventName("  Bot Send!  ")).toBe("bot-send");
    expect(normalizeEventName("client:/leads/:id")).toBe("client:/leads/:id");
    expect(normalizeEventName("x".repeat(200))).toHaveLength(80);
    expect(normalizeEventName("!!!")).toBe("");
  });

  it("masks emails and long digit runs so they never become event names", () => {
    expect(normalizeEventName("client:/pacientes/30123456/juan@gmail.com")).toBe("client:/pacientes/:num/:email");
    expect(normalizeEventName("bot:send +54 9 11 5555-1234")).toBe("bot:send-:num");
    expect(normalizeEventName("page:/dni/30.123.456")).toBe("page:/dni/:num");
    expect(normalizeEventName("30123456/x")).toBe("num/x"); // still starts with a letter or digit
    expect(normalizeEventName("juan@gmail.com")).toBe("email");
    expect(normalizeEventName("cron:2026-10-20")).toBe("cron:2026-10-20"); // dates and short numbers stay
    expect(normalizeEventName("api/v2/123456")).toBe("api/v2/123456");
    const long = normalizeEventName("x".repeat(75) + "/5491155551234");
    expect(long).not.toMatch(/\d{7}/);
  });

  it("strips a dash left by the 80-char cut", () => {
    expect(normalizeEventName("a".repeat(79) + "-b")).toBe("a".repeat(79));
  });

  it("runs in linear time on hostile 100 KB names", () => {
    for (const bad of ["a" + "-".repeat(100_000) + "x", "/(".repeat(50_000), "[[...".repeat(20_000), "(".repeat(100_000), "a" + "!".repeat(100_000)]) {
      const t = performance.now();
      normalizeEventName(bad);
      expect(performance.now() - t).toBeLessThan(50);
    }
  });
});
