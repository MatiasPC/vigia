import {
  MAX_ENVIRONMENT_CHARS,
  MAX_MESSAGE_CHARS,
  MAX_REDACT_CHARS_PER_REQUEST,
  MAX_RELEASE_CHARS,
  MAX_STACK_CHARS,
  REDACT_LOOKAHEAD_CHARS,
} from "../config";
import { MAX_VALUE_CHARS } from "../lib/redact";
import type { EventInput } from "../schemas";

// The redactor's regexes are linear but costly per char on crafted text, so a request may hand it at most
// MAX_REDACT_CHARS_PER_REQUEST chars in total: the service/component names normalized during validation (passed
// in as `alreadyRead`), then the event text of services/ingest.ts redactEvent. Names, messages, environments and
// releases are always read in full (a whole batch of the longest ones fits, see the test); what is left goes to
// metadata, then to stacks: stacks are cut first. Each share is max-min fair, so small demands are met in full.

/** Chars cutAndRedact(text, max) reads: the cut plus the lookahead that keeps a straddling email whole. */
const reads = (text: string | undefined, max: number) => (text === undefined ? 0 : Math.min(text.length, max + REDACT_LOOKAHEAD_CHARS));

/**
 * An upper bound of what cleanMetadata hands the redactor for one entry: the key, a string value (cut first),
 * a number's digits, and for a nested value its strings plus the cut of its JSON text.
 */
function entryCost(key: string, value: unknown): number {
  if (typeof value === "string") return key.length + reads(value, MAX_VALUE_CHARS);
  if (typeof value === "number") return key.length + String(value).length;
  if (value === null || typeof value !== "object") return key.length;
  return key.length + JSON.stringify(value).length + MAX_VALUE_CHARS + REDACT_LOOKAHEAD_CHARS;
}

const TRUNCATED_KEY = "_truncated";

function metadataCost(meta: Record<string, unknown> | undefined): number {
  if (!meta) return 0;
  let cost = 0;
  for (const [k, v] of Object.entries(meta)) cost += entryCost(k, v);
  return cost;
}

/** Keeps the leading entries that fit `allowance` (in cleanMetadata's order) and marks the cut with _truncated. */
function trimMetadata(meta: Record<string, unknown>, allowance: number): Record<string, unknown> {
  if (allowance < TRUNCATED_KEY.length) return {}; // not even room for the marker
  const kept: [string, unknown][] = [];
  let used = TRUNCATED_KEY.length;
  for (const [k, v] of Object.entries(meta)) {
    const cost = entryCost(k, v);
    if (used + cost > allowance) break;
    kept.push([k, v]);
    used += cost;
  }
  kept.push([TRUNCATED_KEY, true]);
  return Object.fromEntries(kept); // own data properties, even for a "__proto__" key
}

/** Max-min fair split of `total` among `demands`: demands that fit are met in full, the rest share equally. */
export function fairShares(demands: readonly number[], total: number): number[] {
  const shares = demands.map(() => 0);
  const order = demands.map((_, i) => i).sort((a, b) => demands[a]! - demands[b]!);
  let left = Math.max(0, Math.floor(total));
  order.forEach((i, k) => {
    shares[i] = Math.min(demands[i]!, Math.floor(left / (order.length - k)));
    left -= shares[i]!;
  });
  return shares;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/**
 * Returns the events cut so the redactor reads at most MAX_REDACT_CHARS_PER_REQUEST chars in the request, counting
 * the `alreadyRead` chars it spent on names during validation; untouched when they fit.
 */
export function fitRedactionBudget(events: EventInput[], alreadyRead = 0): EventInput[] {
  const fixed = sum(
    events.map((e) => reads(e.message, MAX_MESSAGE_CHARS) + reads(e.environment, MAX_ENVIRONMENT_CHARS) + reads(e.release, MAX_RELEASE_CHARS)),
  );
  const meta = events.map((e) => metadataCost(e.metadata));
  const stack = events.map((e) => reads(e.stack, MAX_STACK_CHARS));
  let left = MAX_REDACT_CHARS_PER_REQUEST - alreadyRead - fixed;
  if (sum(meta) + sum(stack) <= left) return events;

  const metaShares = fairShares(meta, left);
  const metadata = events.map((e, i) => (metaShares[i]! < meta[i]! ? trimMetadata(e.metadata!, metaShares[i]!) : e.metadata));
  left -= sum(metadata.map(metadataCost)); // entries are kept whole: what a trim leaves unused goes to the stacks
  const stackShares = fairShares(stack, left);
  return events.map((e, i) => {
    let out = e;
    if (stackShares[i]! < stack[i]!) out = { ...out, stack: stackShares[i]! > 0 ? e.stack!.slice(0, stackShares[i]) : undefined };
    if (metadata[i] !== e.metadata) out = { ...out, metadata: metadata[i] };
    return out;
  });
}
