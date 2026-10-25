import { BROWSER_MAX_MESSAGE_CHARS, REDACT_LOOKAHEAD_CHARS } from "../config";
import type { EventInput } from "../schemas";

// Browser-relayed events are those whose metadata.origin is exactly "client-error": the apps' public relay routes
// (the guide's /api/client-error) set it, server code never does. Anyone can reach those routes anonymously, so the
// hub gives these events a budget of their own (services/ratelimit.ts), stores less of their text, and labels them
// `source: "browser"` in query results (security audits A-M1, B-M2, C-M1, B-H1.4).

export const BROWSER_ORIGIN = "client-error";
/** The only metadata keys kept from a browser-relayed event (the relay's own fields). */
const BROWSER_METADATA_KEYS = ["origin", "path", "digest", "ref", "route"] as const;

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
 */
export function reduceBrowserEvent(e: EventInput): EventInput {
  const meta = e.metadata ?? {};
  const kept = BROWSER_METADATA_KEYS.filter((k) => Object.hasOwn(meta, k)).map((k) => [k, meta[k]] as const);
  return {
    ...e,
    message: e.message.slice(0, BROWSER_MAX_MESSAGE_CHARS + REDACT_LOOKAHEAD_CHARS),
    stack: undefined,
    metadata: Object.fromEntries(kept),
  };
}
