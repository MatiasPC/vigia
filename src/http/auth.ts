import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import { safeEqual } from "../lib/tokens";
import { findProjectByIngestToken } from "../services/projects";
import { ApiError } from "./errors";

const MIN_AGENT_TOKEN_LENGTH = 24;
const INGEST_PREFIX = "vgi_";

function bearer(header: string | undefined): string {
  const m = /^Bearer\s+(.*)$/i.exec(header ?? "");
  const token = m?.[1]?.trim() ?? "";
  if (!token) {
    throw new ApiError(401, "missing_token", "Send the token as 'Authorization: Bearer <token>'.", {
      hint: "Agents use AGENT_TOKEN; apps send their project's vgi_ ingest token.",
    });
  }
  return token;
}

export const requireAgent: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = bearer(c.req.header("authorization"));
  const expected = c.env.AGENT_TOKEN;
  if (!expected || expected.length < MIN_AGENT_TOKEN_LENGTH) {
    throw new ApiError(503, "agent_token_not_configured", "The hub has no usable AGENT_TOKEN (needs at least 24 characters).", {
      hint: "Set it with: npx wrangler secret put AGENT_TOKEN",
    });
  }
  if (token.startsWith(INGEST_PREFIX)) {
    throw new ApiError(403, "wrong_token_type", "This endpoint needs the agent token, not a project ingest token.", {
      hint: "Use the AGENT_TOKEN (vga_...) as the bearer token.",
    });
  }
  if (!(await safeEqual(token, expected))) {
    throw new ApiError(401, "invalid_token", "The agent token is not valid.", { hint: "Check AGENT_TOKEN matches the Worker secret." });
  }
  await next();
};

export const requireIngest: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = bearer(c.req.header("authorization"));
  if (!token.startsWith(INGEST_PREFIX)) {
    throw new ApiError(403, "wrong_token_type", "This endpoint needs a project ingest token (vgi_...), not the agent token.", {
      hint: "Agents can send a test event with POST /api/v1/projects/:slug/test-event",
    });
  }
  const found = await findProjectByIngestToken(c.env.DB, token);
  if (!found) {
    throw new ApiError(401, "invalid_token", "The ingest token is unknown or revoked.", {
      hint: "POST /api/v1/projects/<slug>/tokens issues a new ingest token",
    });
  }
  c.set("project", found.project);
  c.set("tokenId", found.tokenId);
  await next();
};
