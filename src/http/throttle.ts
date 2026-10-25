import { FAILED_AUTH_LIMIT_PER_MINUTE, FAILED_AUTH_TRACKED_ADDRESSES } from "../config";

// Per-isolate memory of failed authentications in the current minute, keyed by client address. Never D1: its point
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

const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/;

/**
 * The throttle key of a client address: an IPv4 address as is; an IPv6 address by its /64, since one subscriber
 * usually holds a whole /64 and could otherwise rotate through it. Any spelling of the same /64 gives the same key.
 */
export function addressKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const addr = ip.toLowerCase().split("%", 1)[0]!; // drop a zone id
  const mapped = IPV4_MAPPED_RE.exec(addr);
  if (mapped) return mapped[1]!;
  const halves = addr.split("::");
  if (halves.length > 2) return addr; // not an IPv6 address: key it as sent
  const groups = (s: string) => (s ? s.split(":") : []);
  const width = (gs: string[]) => gs.reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0); // an embedded IPv4 is 2 groups
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  const zeros = halves.length === 2 ? Array<string>(Math.max(0, 8 - width(head) - width(tail))).fill("0") : [];
  const prefix = [...head, ...zeros, ...tail].slice(0, 4).map((g) => (Number.parseInt(g, 16) || 0).toString(16));
  return `${prefix.join(":")}::/64`;
}

/**
 * Seconds this address must wait before trying to authenticate again, or 0. `ip` is cf-connecting-ip, which
 * Cloudflare always sets (and overwrites); without it (only outside Cloudflare) there is nothing to key on.
 */
export function authRetryAfter(ip: string | undefined, now = Date.now()): number {
  if (!ip) return 0;
  roll(now);
  if ((failures.get(addressKey(ip)) ?? 0) < FAILED_AUTH_LIMIT_PER_MINUTE) return 0;
  return Math.max(1, 60 - Math.floor((now % 60_000) / 1000));
}

export function noteAuthFailure(ip: string | undefined, now = Date.now()): void {
  if (!ip) return;
  roll(now);
  const key = addressKey(ip);
  const count = failures.get(key);
  if (count === undefined && failures.size >= FAILED_AUTH_TRACKED_ADDRESSES) {
    failures.delete(failures.keys().next().value!); // Maps iterate in insertion order: drop the oldest
  }
  failures.set(key, (count ?? 0) + 1);
}

/** For tests: how many addresses are tracked now. */
export function trackedAddresses(): number {
  return failures.size;
}
