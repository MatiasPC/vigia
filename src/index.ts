import { Hono } from "hono";
import type { AppEnv } from "./env";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireAgent } from "./http/auth";
import { buildMcpServer } from "./mcp/server";
import { handleError, handleNotFound } from "./http/errors";
import { eventRoutes } from "./routes/events";
import { projectRoutes } from "./routes/projects";
import { baseUrl, publicRoutes } from "./routes/public";

const app = new Hono<AppEnv>();

app.route("/", publicRoutes);
app.route("/api/v1/projects", projectRoutes);
app.route("/api/v1/events", eventRoutes);
app.all("/mcp", requireAgent, (c) => {
  const base = baseUrl(c);
  return createMcpHandler(() => buildMcpServer(c.env, base), { responseMode: "auto" }).fetch(c.req.raw);
});
app.onError(handleError);
app.notFound(handleNotFound);

export default app;
