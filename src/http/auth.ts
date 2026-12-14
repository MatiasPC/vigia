import type { Context, MiddlewareHandler } from "hono";
import type { AgentScope, AppEnv, Bindings } from "../env";
import { safeEqual } from "../lib/tokens";
import { findProjectByIngestToken, type ProjectWithToken } from "../services/projects";
import { ApiError } from "./errors";
import { authRetryAfter, noteAuthFailure } from "./throttle";

const MIN_AGENT_TOKEN_LENGTH = 24;
export const INGEST_PREFIX = "vgi_";
export const READ_PREFIX = "vgr_";
export const TRIAGE_PREFIX = "vgt_";

/** Methods the read-only agent token may use on REST routes: an allowlist, so any new method needs AGENT_TOKEN. */
const READ_METHODS = new Set(["GET", "HEAD"]);

function bearer(header: string | undefined): string {
  const m = /^Bearer\s+(.*)$/i.exec(header ?? "");
  const token = m?.[1]?.trim() ?? "";
  if (!token) {
    throw new ApiError(401, "missing_token", "Send the token as 'Authorization: Bearer <token>'.", {
      hint: "Agents use AGENT_TOKEN (or AGENT_READ_TOKEN, vgr_..., for reads); apps send their project's vgi_ ingest token.",
    });
  }
  return token;
}

// The prefixes keep the kinds apart: vgi_ is an ingest token, vgr_ the read token, vgt_ the triage token, anything else the admin token.
const adminUsable = (t: string | undefined): t is string =>
  !!t && t.length >= MIN_AGENT_TOKEN_LENGTH && !t.startsWith(INGEST_PREFIX) && !t.startsWith(READ_PREFIX) && !t.startsWith(TRIAGE_PREFIX);
const prefixUsable = (prefix: string) => (t: string | undefined): t is string => !!t && t.length >= MIN_AGENT_TOKEN_LENGTH && t.startsWith(prefix);
const readUsable = prefixUsable(READ_PREFIX);
const triageUsable = prefixUsable(TRIAGE_PREFIX);

/** Misconfigured secrets are the operator's problem: logged here (names and rules only), never told to the caller. */
function logMisconfiguration(env: Bindings): void {
  if (!adminUsable(env.AGENT_TOKEN)) {
    console.error("agent_token_not_configured: AGENT_TOKEN must be at least 24 characters and not start with vgi_, vgr_ or vgt_");
  }
  if (env.AGENT_READ_TOKEN !== undefined && !readUsable(env.AGENT_READ_TOKEN)) {
    console.error("agent_read_token_not_configured: AGENT_READ_TOKEN must start with vgr_ and be at least 24 characters");
  }
  if (env.AGENT_TRIAGE_TOKEN !== undefined && !triageUsable(env.AGENT_TRIAGE_TOKEN)) {
    console.error("agent_triage_token_not_configured: AGENT_TRIAGE_TOKEN must start with vgt_ and be at least 24 characters");
  }
}

function invalidAgentToken(env: Bindings): ApiError {
  logMisconfiguration(env);
  return new ApiError(401, "invalid_token", "The agent token is not valid.", {
    hint: "Check the token matches the Worker secret AGENT_TOKEN (or AGENT_READ_TOKEN for a vgr_ token, AGENT_TRIAGE_TOKEN for a vgt_ one).",
  });
}

/**
 * Runs an authentication step behind the failed-auth throttle: an address over its limit is refused before
 * the token is looked at (no D1), and a failed step (401, or a token of the wrong kind) counts against it.
 */
async function throttled<T>(c: Context<AppEnv>, authenticate: () => Promise<T>): Promise<T> {
  const ip = c.req.header("cf-connecting-ip");
  const wait = authRetryAfter(ip);
  if (wait > 0) {
    throw new ApiError(
      429,
      "too_many_failed_auths",
      `Too many failed authentications from this address; retry in ${wait}s.`,
      { retry_after_seconds: wait, hint: "Check the token before retrying: each failed attempt counts against this address." },
      { "retry-after": String(wait) },
    );
  }
  try {
    return await authenticate();
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.code === "wrong_token_type")) noteAuthFailure(ip);
    throw err;
  }
}

async function authenticateAgent(c: Context<AppEnv>): Promise<AgentScope> {
  const token = bearer(c.req.header("authorization"));
  if (token.startsWith(INGEST_PREFIX)) {
    throw new ApiError(403, "wrong_token_type", "This endpoint needs an agent token, not a project ingest token.", {
      hint: "Use the AGENT_TOKEN (or the read-only AGENT_READ_TOKEN, vgr_...) as the bearer token.",
    });
  }
  const scope: AgentScope = token.startsWith(READ_PREFIX) ? "read" : token.startsWith(TRIAGE_PREFIX) ? "triage" : "admin";
  const expected = { admin: c.env.AGENT_TOKEN, read: c.env.AGENT_READ_TOKEN, triage: c.env.AGENT_TRIAGE_TOKEN }[scope];
  const usable = { admin: adminUsable, read: readUsable, triage: triageUsable }[scope](expected);
  if (!usable || !(await safeEqual(token, expected!))) throw invalidAgentToken(c.env);
  return scope;
}

/** REST agent routes: AGENT_TOKEN for everything; the read and triage tokens for GET/HEAD only (see requireTriage). */
export const requireAgent: MiddlewareHandler<AppEnv> = async (c, next) => {
  const scope = await throttled(c, () => authenticateAgent(c));
  if (scope !== "admin" && !READ_METHODS.has(c.req.method)) {
    throw new ApiError(403, "read_only_token", "This agent token (vgr_... or vgt_...) cannot do this; this request needs AGENT_TOKEN.", {
      hint: "Reads (GET) work with this token; ask the human to run writes with the AGENT_TOKEN.",
    });
  }
  c.set("agentScope", scope);
  await next();
};

/** Recording a triage verdict: the one write the triage token may do. */
export const requireTriage: MiddlewareHandler<AppEnv> = async (c, next) => {
  const scope = await throttled(c, () => authenticateAgent(c));
  if (scope === "read") {
    throw new ApiError(403, "read_only_token", "The read-only agent token (vgr_...) cannot record verdicts.", {
      hint: "Use the triage token (AGENT_TRIAGE_TOKEN, vgt_...) or AGENT_TOKEN.",
    });
  }
  c.set("agentScope", scope);
  await next();
};

/** /mcp: every agent token; a session opened with the read or triage token only gets its tools (see mcp/server.ts). */
export const requireMcpAgent: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("agentScope", await throttled(c, () => authenticateAgent(c)));
  await next();
};

async function authenticateIngest(c: Context<AppEnv>): Promise<ProjectWithToken> {
  const token = bearer(c.req.header("authorization"));
  if (!token.startsWith(INGEST_PREFIX)) {
    throw new ApiError(403, "wrong_token_type", "This endpoint needs a project ingest token (vgi_...), not an agent token.", {
      hint: "Agents can send a test event with POST /api/v1/projects/:slug/test-event",
    });
  }
  const found = await findProjectByIngestToken(c.env.DB, token);
  if (!found) {
    throw new ApiError(401, "invalid_token", "The ingest token is unknown or revoked.", {
      hint: "POST /api/v1/projects/<slug>/tokens issues a new ingest token",
    });
  }
  return found;
}

export const requireIngest: MiddlewareHandler<AppEnv> = async (c, next) => {
  const found = await throttled(c, () => authenticateIngest(c));
  c.set("project", found.project);
  c.set("tokenId", found.tokenId);
  await next();
};
