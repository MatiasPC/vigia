import { Hono, type Context } from "hono";
import { z } from "zod";
import { BROWSER_EVENT_MAX_BODY_BYTES, BROWSER_MAX_PATH_CHARS, BROWSER_PAUSE_SECONDS } from "../config";
import type { AppEnv, ProjectRow } from "../env";
import { readBodyText } from "../http/body";
import { ApiError } from "../http/errors";
import type { PendingAlert } from "../services/alerts";
import { BROWSER_ORIGIN, buildStack, validFrames } from "../services/browser-events";
import { anyKeyAllowsOrigin, findBrowserKey, keyOrigins, originAllowed } from "../services/browser-keys";
import { hubDailyEvents } from "../services/hub-budget";
import { ingestEvents } from "../services/ingest";
import { notify } from "../services/notify";
import { findProjectById } from "../services/projects";
import { baseUrl } from "./public";

// POST /api/v1/browser-events: a page's own errors, sent by v.js with a public browser key (vgb_...). Anonymous by
// design, so every answer is cheap: a missing Origin or a malformed key costs no D1 query, an unknown key or a
// disallowed Origin at most the (cached) key lookup, and a refusal past a limit is answered from the per-isolate
// memory of services/ratelimit.ts. The event is stored as browser-relayed (metadata.origin "client-error"), so the
// browser budget, the new-issue cap and the browser alert cap apply to it unchanged. Every 403 and 429 tells v.js
// to stay quiet for a while (x-vigia-pause, seconds). Only 204 and readable 429s reach the page as statuses; 400, 413
// and 5xx carry no CORS header, so the browser's fetch rejects and v.js pauses for 1 h. That is intended: it quiets
// visitors during an outage.

export const browserEventRoutes = new Hono<AppEnv>();

const KEY_RE = /^vgb_[A-Za-z0-9]{32}$/;

const BrowserEventIn = z.object({
  key: z.string(),
  message: z.string().min(1),
  frames: z.array(z.unknown()).nullish(),
  path: z.unknown().optional(), // anything that is not a valid path is stored as "/"
  release: z.string().nullish(),
  environment: z.string().nullish(),
  kind: z.enum(["error", "unhandledrejection"]).nullish(),
});

// Per-isolate cache of a key's project, like the key cache (services/browser-keys.ts): a beacon storm on a known key
// then reaches D1 only through the rate limiter, which answers refusals from memory too.
const PROJECT_TTL_MS = 60_000;
const PROJECT_CACHE_MAX = 500;
const projects = new Map<string, { row: ProjectRow | null; expires: number }>();

async function keyProject(db: D1Database, id: string, now: Date): Promise<ProjectRow | null> {
  const hit = projects.get(id);
  if (hit && hit.expires > now.getTime()) return hit.row;
  const row = await findProjectById(db, id);
  projects.delete(id);
  if (projects.size >= PROJECT_CACHE_MAX) projects.delete(projects.keys().next().value as string);
  projects.set(id, { row, expires: now.getTime() + PROJECT_TTL_MS });
  return row;
}

/** The stored path: query and hash stripped, cut to BROWSER_MAX_PATH_CHARS, and "/" unless it starts with "/". */
function cleanPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const path = raw.split(/[?#]/, 1)[0]!.slice(0, BROWSER_MAX_PATH_CHARS);
  return path.startsWith("/") ? path : "/";
}

const VARY = { vary: "origin" };

function cors(origin: string): Record<string, string> {
  return { ...VARY, "access-control-allow-origin": origin, "access-control-expose-headers": "retry-after, x-vigia-pause" };
}

/** A short error answer; a 403 or 429 carries x-vigia-pause, at least BROWSER_PAUSE_SECONDS and never below Retry-After. */
function fail(c: Context<AppEnv>, status: 400 | 403 | 413 | 429, code: string, message: string, headers: Record<string, string> = {}, extra = {}) {
  const out: Record<string, string> = { ...VARY, ...headers };
  if (status === 403 || status === 429) {
    const retry = Number(headers["retry-after"] ?? 0);
    out["x-vigia-pause"] = String(Math.max(BROWSER_PAUSE_SECONDS, Number.isFinite(retry) ? retry : 0));
  }
  return c.json({ error: { code, message, ...extra } }, status, out);
}

const badKey = (c: Context<AppEnv>) => fail(c, 403, "browser_key_invalid", "Unknown or revoked browser key.");
const badOrigin = (c: Context<AppEnv>) => fail(c, 403, "origin_not_allowed", "This Origin is not allowed for the key.");

browserEventRoutes.options("/", async (c) => {
  const origin = c.req.header("origin");
  if (!origin || !(await anyKeyAllowsOrigin(c.env.DB, origin, new Date()))) return badOrigin(c);
  return c.body(null, 204, {
    ...cors(origin.toLowerCase()),
    "access-control-allow-methods": "POST",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
  });
});

browserEventRoutes.post("/", async (c) => {
  const now = new Date();
  const origin = c.req.header("origin");
  if (!origin) return badOrigin(c);

  let text: string;
  try {
    text = await readBodyText(c.req.raw, BROWSER_EVENT_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof ApiError && err.status === 413) {
      return fail(c, 413, "payload_too_large", `The body exceeds ${BROWSER_EVENT_MAX_BODY_BYTES} bytes.`);
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail(c, 400, "invalid_json", "The body is not valid JSON.");
  }
  const parsed = BrowserEventIn.safeParse(raw);
  if (!parsed.success) return fail(c, 400, "invalid_body", "Expected {key, message, frames?, path?, release?, environment?, kind?}.");
  const input = parsed.data;

  if (!KEY_RE.test(input.key)) return badKey(c);
  const key = await findBrowserKey(c.env.DB, input.key, now);
  if (!key) return badKey(c);
  if (!originAllowed(keyOrigins(key), origin)) return badOrigin(c);
  const allowed = cors(origin.toLowerCase()); // the origin as matched (originAllowed lowercases), not the raw header
  const project = await keyProject(c.env.DB, key.project_id, now);
  if (!project) return badKey(c);

  const event = {
    service: "web",
    component: "browser",
    type: "error",
    severity: "error",
    message: input.message,
    environment: input.environment || "production",
    release: input.release ?? undefined,
    metadata: { origin: BROWSER_ORIGIN, path: cleanPath(input.path), kind: input.kind ?? "error", via: "browser-key" },
  };
  const browserKey = { stack: buildStack(validFrames(input.frames ?? [], origin)) };

  const alerts: PendingAlert[] = [];
  const opts = { hubBudget: hubDailyEvents(c.env), onAlerts: (raised: PendingAlert[]) => alerts.push(...raised), browserKey };
  try {
    await ingestEvents(c.env.DB, project, key.id, event, now, opts);
    return c.body(null, 204, allowed);
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) {
      const retry = err.headers?.["retry-after"] ?? "60";
      return fail(c, 429, err.code, "Refused by a limit; pause sending.", { ...allowed, "retry-after": retry }, { retry_after_seconds: Number(retry) });
    }
    throw err;
  } finally {
    // Refusals (429) raise alerts too. notify never throws; it runs after the response.
    if (alerts.length > 0) c.executionCtx.waitUntil(notify(c.env, alerts, { hubUrl: baseUrl(c) }));
  }
});
