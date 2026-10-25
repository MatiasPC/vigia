import { ApiError, clip } from "../http/errors";

const HINT = 'Use a relative window like "30m", "24h", "7d" or an ISO timestamp such as "2026-10-20T00:00:00Z".';
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const MAX_WINDOW_MS = 90 * UNIT_MS.d!;

function invalid(field: "since" | "until", value: string): ApiError {
  return new ApiError(422, "invalid_field", `Invalid ${field} "${clip(value)}". ${HINT}`, { field });
}

function parseInstant(field: "since" | "until", value: string, now: Date): Date {
  const rel = /^(\d+)([mhd])$/.exec(value);
  if (rel) {
    const d = new Date(now.getTime() - Number(rel[1]) * UNIT_MS[rel[2]!]!);
    if (Number.isNaN(d.getTime())) throw invalid(field, value);
    return d;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw invalid(field, value);
}

export function parseWindow(
  since?: string,
  until?: string,
  now: Date = new Date(),
): { since: string; until: string; hours: number } {
  const to = until ? parseInstant("until", until, now) : now;
  const from = parseInstant("since", since || "24h", now);
  if (from.getTime() >= to.getTime()) {
    throw new ApiError(422, "invalid_field", `"since" must be earlier than "until". ${HINT}`, { field: "since" });
  }
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
    throw new ApiError(422, "invalid_field", `Window is longer than the 90d maximum. ${HINT}`, { field: "since" });
  }
  return {
    since: from.toISOString(),
    until: to.toISOString(),
    hours: Math.ceil((to.getTime() - from.getTime()) / UNIT_MS.h!),
  };
}

/** "2026-10-20T16:09:42.000Z" -> "2026-10-20T16" */
export function hourBucket(iso: string): string {
  return iso.slice(0, 13);
}

/** "2026-10-20T16:09:42.000Z" -> "2026-10-20T16:09" */
export function minuteBucket(iso: string): string {
  return iso.slice(0, 16);
}
