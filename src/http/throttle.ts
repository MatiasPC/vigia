import { FAILED_AUTH_LIMIT_PER_MINUTE, FAILED_AUTH_TRACKED_ADDRESSES } from "../config";

// Per-isolate memory of failed authentications in the current minute, keyed by client IP. Never D1: its point
// is that a guessing or flooding client is answered without a token lookup. Only the current minute is kept
// (the map is dropped when the minute changes), and at most FAILED_AUTH_TRACKED_ADDRESSES addresses (the
// oldest is evicted), so memory stays bounded. A fresh isolate starts empty, which only makes it lenient.
let minute = -1;
const failures = new Map<string, number>();

function roll(now: number): void {
  const current = Math.floor(now / 60_000);
  if (current !== minute) {
    minute = current;
    failures.clear();
  }
}

/**
 * Seconds this address must wait before trying to authenticate again, or 0. `ip` is cf-connecting-ip, which
 * Cloudflare always sets (and overwrites); without it (only outside Cloudflare) there is nothing to key on.
 */
export function authRetryAfter(ip: string | undefined, now = Date.now()): number {
  if (!ip) return 0;
  roll(now);
  if ((failures.get(ip) ?? 0) < FAILED_AUTH_LIMIT_PER_MINUTE) return 0;
  return Math.max(1, 60 - Math.floor((now % 60_000) / 1000));
}

export function noteAuthFailure(ip: string | undefined, now = Date.now()): void {
  if (!ip) return;
  roll(now);
  const count = failures.get(ip);
  if (count === undefined && failures.size >= FAILED_AUTH_TRACKED_ADDRESSES) {
    failures.delete(failures.keys().next().value!); // Maps iterate in insertion order: drop the oldest
  }
  failures.set(ip, (count ?? 0) + 1);
}

/** For tests: how many addresses are tracked now. */
export function trackedAddresses(): number {
  return failures.size;
}
