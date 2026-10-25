import { Hono } from "hono";
import { MAX_BODY_BYTES } from "./config";
import type { AppEnv } from "./env";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpAgent } from "./http/auth";
import { buildMcpServer } from "./mcp/server";
import { handleError, handleNotFound } from "./http/errors";
import { httpsOnly, refuseBrowserOrigin, securityHeaders } from "./http/security";
import { eventRoutes } from "./routes/events";
import { projectRoutes } from "./routes/projects";
import { baseUrl, publicRoutes } from "./routes/public";

const app = new Hono<AppEnv>();

// Registered before every route: headers wrap all responses, and the scheme check runs before any auth or body read.
app.use("*", securityHeaders);
app.use("*", httpsOnly);

app.route("/", publicRoutes);
app.route("/api/v1/projects", projectRoutes);
app.route("/api/v1/events", eventRoutes);
app.all("/mcp", refuseBrowserOrigin, requireMcpAgent, (c) => {
  const base = baseUrl(c);
  const scope = c.get("agentScope");
  // The SDK reads the body itself, streamed and cancelled past this bound (413), like readBodyText.
  return createMcpHandler(() => buildMcpServer(c.env, base, scope), { responseMode: "auto", maxRequestBodySize: MAX_BODY_BYTES }).fetch(
    c.req.raw,
  );
});
app.onError(handleError);
app.notFound(handleNotFound);

export default app;
