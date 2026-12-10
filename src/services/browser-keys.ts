import type { z } from "zod";
import { ApiError, clip } from "../http/errors";
import { generateBrowserKey, newId, sha256Hex } from "../lib/tokens";
import type { BrowserKeyCreate } from "../schemas";
import { requireProjectRow } from "./projects";

export interface BrowserKeyRow {
  id: string;
  project_id: string;
  key_hash: string;
  label: string;
  allowed_origins: string; // JSON array of origin patterns
  created_at: string;
  revoked_at: string | null;
}

export type OriginPattern =
  | { kind: "exact"; scheme: "https"; host: string; port: string }
  | { kind: "wildcard"; scheme: "https"; suffix: string; port: string }
  | { kind: "localhost" };

const HOST = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*";
const EXACT_RE = new RegExp(`^https://(${HOST})(?::(\\d{1,5}))?$`);
const WILDCARD_RE = new RegExp(`^https://\\*\\.(${HOST}\\.${HOST})(?::(\\d{1,5}))?$`);
const ORIGIN_RE = new RegExp(`^(https?)://(${HOST})(?::(\\d{1,5}))?$`);

function badOrigin(p: string): ApiError {
  return new ApiError(422, "invalid_field", `'${clip(p)}' is not a valid allowed origin.`, {
    field: "allowed_origins",
    hint: "Use 'https://shop.example.com[:port]' (no path, no trailing slash), 'https://*.example.com' or exactly 'http://localhost:*'.",
  });
}

/** Parses an allowed-origin pattern; throws ApiError 422 (field allowed_origins) when it is not one of the accepted forms. */
export function parseOriginPattern(p: string): OriginPattern {
  if (p === "http://localhost:*") return { kind: "localhost" };
  const lower = p.toLowerCase();
  const wild = WILDCARD_RE.exec(lower);
  if (wild) return { kind: "wildcard", scheme: "https", suffix: wild[1]!, port: wild[2] ?? "" };
  const exact = EXACT_RE.exec(lower);
  if (exact) return { kind: "exact", scheme: "https", host: exact[1]!, port: exact[2] ?? "" };
  throw badOrigin(p);
}

/** Whether `origin` (a request's Origin header) matches any pattern. Stored patterns that no longer parse match nothing. */
export function originAllowed(patterns: string[], origin: string): boolean {
  const m = ORIGIN_RE.exec(origin.toLowerCase());
  if (!m) return false;
  const [, scheme, host, port = ""] = m;
  for (const raw of patterns) {
    let p: OriginPattern;
    try {
      p = parseOriginPattern(raw);
    } catch {
      continue;
    }
    if (p.kind === "localhost") {
      if (scheme === "http" && host === "localhost") return true;
    } else if (scheme === "https" && p.port === port) {
      if (p.kind === "exact" ? host === p.host : host.endsWith(`.${p.suffix}`)) return true;
    }
  }
  return false;
}

export interface BrowserKeyView {
  id: string;
  label: string;
  allowed_origins: string[];
  created_at: string;
  revoked_at: string | null;
}

export async function createBrowserKey(db: D1Database, slug: string, input: z.infer<typeof BrowserKeyCreate>) {
  const project = await requireProjectRow(db, slug);
  const origins = input.allowed_origins.map((o) => {
    parseOriginPattern(o);
    return o.toLowerCase().replace(/^http:\/\/localhost:\*$/, "http://localhost:*");
  });
  const id = newId("bk");
  const key = generateBrowserKey();
  const label = input.label ?? "browser";
  const createdAt = new Date().toISOString();
  await db
    .prepare("INSERT INTO browser_keys (id, project_id, key_hash, label, allowed_origins, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, project.id, await sha256Hex(key), label, JSON.stringify(origins), createdAt)
    .run();
  return {
    id,
    key,
    label,
    allowed_origins: origins,
    created_at: createdAt,
    hint: "This key is public by design: it can be shipped in a page (data-key on the v.js script tag). It only works from the allowed origins and can only report errors. It is shown only once here.",
  };
}

export async function listBrowserKeys(db: D1Database, slug: string): Promise<BrowserKeyView[]> {
  const project = await requireProjectRow(db, slug);
  const { results } = await db
    .prepare("SELECT id, label, allowed_origins, created_at, revoked_at FROM browser_keys WHERE project_id = ? ORDER BY created_at, id")
    .bind(project.id)
    .all<Omit<BrowserKeyView, "allowed_origins"> & { allowed_origins: string }>();
  return results.map((r) => ({ ...r, allowed_origins: JSON.parse(r.allowed_origins) as string[] }));
}

export async function revokeBrowserKey(db: D1Database, slug: string, id: string): Promise<void> {
  const project = await requireProjectRow(db, slug);
  const res = await db
    .prepare("UPDATE browser_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND project_id = ?")
    .bind(new Date().toISOString(), id, project.id)
    .run();
  if (res.meta.changes === 0) {
    throw new ApiError(404, "browser_key_not_found", `No browser key '${clip(id)}' in project '${clip(slug)}'.`, {
      hint: `GET /api/v1/projects/${clip(slug)}/browser-keys lists its key ids`,
    });
  }
}

// Per-isolate cache of lookups by key hash, at most CACHE_TTL_MS stale: a revoked key stops working within that.
// Unknown keys are cached too (as null) so a storm of bad keys does not reach D1. Bounded; the oldest entry goes first.
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 500;
const cache = new Map<string, { row: BrowserKeyRow | null; expires: number }>();

/** Test-only: forgets every cached lookup. */
export function resetBrowserKeyCache(): void {
  cache.clear();
  livePatterns = undefined;
}

/** The live (not revoked) key row for a `vgb_` key, or null. Cached up to 60 s per isolate. */
export async function findBrowserKey(db: D1Database, key: string, now: Date): Promise<BrowserKeyRow | null> {
  const hash = await sha256Hex(key);
  const nowMs = now.getTime();
  const hit = cache.get(hash);
  if (hit && hit.expires > nowMs) return hit.row;
  const row = await db
    .prepare("SELECT * FROM browser_keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(hash)
    .first<BrowserKeyRow>();
  cache.delete(hash);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(hash, { row: row ?? null, expires: nowMs + CACHE_TTL_MS });
  return row ?? null;
}

/** The allowed origins of a key row (stored as a JSON array); a corrupt value allows nothing. */
export function keyOrigins(row: Pick<BrowserKeyRow, "allowed_origins">): string[] {
  try {
    const v: unknown = JSON.parse(row.allowed_origins);
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

// A CORS preflight carries no body, so no key: it is answered for an origin some live key allows. The patterns of
// every live key are read in one query and kept per isolate for CACHE_TTL_MS (a revoked key's origins go within that),
// so a preflight storm costs at most one D1 read per isolate a minute. Bounded: keys are created by the admin only.
const MAX_LIVE_KEYS = 1000;
let livePatterns: { patterns: string[]; expires: number } | undefined;

/** Whether any live (not revoked) browser key allows `origin`. Cached up to 60 s per isolate. */
export async function anyKeyAllowsOrigin(db: D1Database, origin: string, now: Date): Promise<boolean> {
  const nowMs = now.getTime();
  if (!livePatterns || livePatterns.expires <= nowMs) {
    const { results } = await db
      .prepare("SELECT allowed_origins FROM browser_keys WHERE revoked_at IS NULL LIMIT ?")
      .bind(MAX_LIVE_KEYS)
      .all<Pick<BrowserKeyRow, "allowed_origins">>();
    livePatterns = { patterns: results.flatMap(keyOrigins), expires: nowMs + CACHE_TTL_MS };
  }
  return originAllowed(livePatterns.patterns, origin);
}
