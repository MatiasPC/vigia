import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import { baseUrl } from "../routes/public";
import { ApiError } from "./errors";

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

/** Paths whose responses carry tokens or event data: never stored by any cache. */
const NO_STORE_RE = /^\/(?:api\/|mcp$)/;

/** Sets the security headers on every response, including errors, redirects and MCP responses. */
export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const headers = c.res.headers;
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  const path = new URL(c.req.url).pathname;
  if (NO_STORE_RE.test(path)) headers.set("cache-control", "no-store");
  if (path.startsWith("/snippets/") && c.res.ok) headers.set("content-type", "text/plain; charset=utf-8");
};

// `wrangler dev` and the README quickstart talk plain http to the local machine; those requests never leave it.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Plain-http requests (except to loopback): GET/HEAD are redirected to https; anything else is refused before
 * its body or Authorization header is read, because a token sent over http has already crossed the network.
 */
export const httpsOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const url = new URL(c.req.url);
  if (url.protocol !== "http:" || LOOPBACK_HOSTS.has(url.hostname)) return next();
  url.protocol = "https:";
  if (c.req.method === "GET" || c.req.method === "HEAD") return c.redirect(url.toString(), 308);
  const hub = baseUrl(c).replace(/^http:/, "https:");
  throw new ApiError(
    403,
    "https_required",
    `This hub only accepts https: send requests to ${hub}. If this request carried a token, rotate that token: it crossed the network in cleartext.`,
    { hint: "Make VIGIA_URL and the MCP URL start with https://" },
  );
};

/** /mcp is for CLI agents, which send no Origin header; any browser origin is refused (MCP Streamable HTTP spec). */
export const refuseBrowserOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.header("origin") !== undefined) {
    throw new ApiError(403, "origin_not_allowed", "Requests from a browser origin are not allowed on /mcp.", {
      hint: "Connect from an MCP client such as Claude Code, which sends no Origin header.",
    });
  }
  await next();
};
