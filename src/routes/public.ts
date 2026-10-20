import { Hono, type Context } from "hono";
import { INTEGRATE_MD, LLMS_TXT, REPORTER_TS } from "../generated/content";
import type { AppEnv } from "../env";
import { buildOpenApi } from "../openapi";
import { VERSION } from "../version";

export function baseUrl(c: Context<AppEnv>): string {
  const configured = c.env.PUBLIC_URL?.replace(/\/+$/, "");
  return configured || new URL(c.req.url).origin;
}

const interpolate = (text: string, base: string) => text.replaceAll("{{BASE_URL}}", base);

/** The integration guide with the hub URL filled in; served by /integrate.md and the get_integration_guide MCP tool. */
export const renderGuide = (base: string) => interpolate(INTEGRATE_MD, base);

export const publicRoutes = new Hono<AppEnv>();

publicRoutes.get("/", (c) =>
  c.text("Vigía: see /llms.txt (API map), /integrate.md (integration guide), /api/v1/openapi.json (OpenAPI spec).\n"),
);

publicRoutes.get("/health", (c) => c.json({ status: "ok", service: "vigia", version: VERSION }));

publicRoutes.get("/integrate.md", (c) =>
  c.body(renderGuide(baseUrl(c)), 200, { "content-type": "text/markdown; charset=utf-8" }),
);

publicRoutes.get("/llms.txt", (c) =>
  c.body(interpolate(LLMS_TXT, baseUrl(c)), 200, { "content-type": "text/plain; charset=utf-8" }),
);

publicRoutes.get("/snippets/reporter.ts", (c) =>
  c.body(REPORTER_TS, 200, { "content-type": "text/plain; charset=utf-8" }),
);

publicRoutes.get("/api/v1/openapi.json", (c) => c.json(buildOpenApi(baseUrl(c))));
