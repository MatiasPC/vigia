import { BROWSER_MAX_FRAMES, BROWSER_MAX_MESSAGE_CHARS, BROWSER_MAX_PATH_CHARS, REDACT_LOOKAHEAD_CHARS } from "../config";
import type { EventInput } from "../schemas";

// Browser-relayed events are those whose metadata.origin is exactly "client-error": the apps' public relay routes
// (the guide's /api/client-error) set it, server code never does. Anyone can reach those routes anonymously, so the
// hub gives these events a budget of their own (services/ratelimit.ts), stores less of their text, and labels them
// `source: "browser"` in query results (security audits A-M1, B-M2, C-M1, B-H1.4).

export const BROWSER_ORIGIN = "client-error";
/** The only metadata keys kept from a browser-relayed event (the relay's own fields). */
const BROWSER_METADATA_KEYS = ["origin", "path", "digest", "ref", "route"] as const;
/** A browser-key event (POST /api/v1/browser-events) also keeps the two fields the hub itself set on it. */
const KEYED_METADATA_KEYS = [...BROWSER_METADATA_KEYS, "kind", "via"] as const;

export type EventSource = "browser" | "server";

export function isBrowserEvent(e: EventInput): boolean {
  return e.metadata !== undefined && Object.hasOwn(e.metadata, "origin") && e.metadata.origin === BROWSER_ORIGIN;
}

/** `source` of a stored event, from its stored metadata. */
export function eventSource(metadata: Record<string, unknown>): EventSource {
  return Object.hasOwn(metadata, "origin") && metadata.origin === BROWSER_ORIGIN ? "browser" : "server";
}

/**
 * A browser-relayed event as the hub keeps it, before the redaction budget: no stack, only the relay's metadata keys
 * (origin first), and the message pre-cut to what cutting it to BROWSER_MAX_MESSAGE_CHARS reads, so the budget does
 * not reserve chars that will never be stored. Its text is then stripped, clipped and redacted like any other event's
 * (services/ingest.ts), where line breaks and tabs collapse to one space.
 *
 * `keyed` is given only by POST /api/v1/browser-events (IngestOptions.browserKey): the event then keeps `kind` and
 * `via` too, and the stack the hub built from validated frames (none when no frame was valid). A relayed event never
 * gets either, whatever its metadata says.
 */
export function reduceBrowserEvent(e: EventInput, keyed?: { stack: string }): EventInput {
  const meta = e.metadata ?? {};
  const keys = keyed ? KEYED_METADATA_KEYS : BROWSER_METADATA_KEYS;
  const kept = keys.filter((k) => Object.hasOwn(meta, k)).map((k) => [k, meta[k]] as const);
  return {
    ...e,
    message: e.message.slice(0, BROWSER_MAX_MESSAGE_CHARS + REDACT_LOOKAHEAD_CHARS),
    stack: keyed && keyed.stack !== "" ? keyed.stack : undefined,
    metadata: Object.fromEntries(kept),
  };
}

/** One stack frame a browser-key event may carry, as kept: `path` is the file URL's pathname (no query, no hash). */
export interface Frame {
  fn: string;
  path: string;
  line: number;
  col: number;
}

const FN_RE = /^[A-Za-z0-9_$.<>\[\] ]{0,80}$/;
const MAX_POSITION = 1_000_000;
const position = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_POSITION;

/**
 * The frames of a browser-key event worth keeping, at most BROWSER_MAX_FRAMES, in order. A frame is kept only when its
 * `file` is an http(s) URL of `origin` itself (the request's allowed Origin), with the Origin's own scheme, `line` and `col` are integers from 1 to 1,000,000,
 * and `fn` is absent (kept as `<anonymous>`) or matches FN_RE. Anything else is dropped, never stored.
 */
export function validFrames(frames: readonly unknown[], origin: string): Frame[] {
  let own: URL;
  try {
    own = new URL(origin);
  } catch {
    return [];
  }
  if (own.protocol !== "http:" && own.protocol !== "https:") return [];
  const kept: Frame[] = [];
  for (const f of frames) {
    if (kept.length >= BROWSER_MAX_FRAMES) break;
    if (f === null || typeof f !== "object" || Array.isArray(f)) continue;
    const { fn, file, line, col } = f as Record<string, unknown>;
    if (typeof file !== "string" || !position(line) || !position(col)) continue;
    if (fn !== undefined && fn !== null && (typeof fn !== "string" || !FN_RE.test(fn))) continue;
    let url: URL;
    try {
      url = new URL(file);
    } catch {
      continue;
    }
    // The scheme is checked too: a same-origin blob: (or filesystem:) URL has the page's origin but an opaque path that
    // would keep any text verbatim; data: and javascript: have origin "null".
    if (url.protocol !== own.protocol || url.origin !== own.origin) continue;
    if (url.pathname.length > BROWSER_MAX_PATH_CHARS) continue;
    kept.push({ fn: typeof fn === "string" && fn.trim() !== "" ? fn : "<anonymous>", path: url.pathname, line, col });
  }
  return kept;
}

/** The stack the hub stores for a browser-key event: one `    at fn (path:line:col)` line per kept frame. */
export function buildStack(frames: readonly Frame[]): string {
  return frames.map((f) => `    at ${f.fn} (${f.path}:${f.line}:${f.col})`).join("\n");
}
