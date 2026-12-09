import { Hono } from "hono";
import { MAX_BODY_BYTES } from "./config";
import type { AppEnv, Bindings } from "./env";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpAgent } from "./http/auth";
import { buildMcpServer } from "./mcp/server";
import { handleError, handleNotFound, logError } from "./http/errors";
import { httpsOnly, refuseBrowserOrigin, securityHeaders } from "./http/security";
import { eventRoutes } from "./routes/events";
import { issueRoutes } from "./routes/issues";
import { monitorRoutes } from "./routes/monitors";
import { projectRoutes } from "./routes/projects";
import { webhookRoutes } from "./routes/webhooks";
import { baseUrl, publicRoutes } from "./routes/public";
import { purgeExpired } from "./services/retention";

const app = new Hono<AppEnv>();

// Registered before every route: headers wrap all responses, and the scheme check runs before any auth or body read.
app.use("*", securityHeaders);
app.use("*", httpsOnly);

app.route("/", publicRoutes);
app.route("/api/v1/projects/:slug/monitors", monitorRoutes);
app.route("/api/v1/projects", projectRoutes);
app.route("/api/v1/events", eventRoutes);
app.route("/api/v1/issues", issueRoutes);
app.route("/api/v1/webhooks", webhookRoutes);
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

/**
 * The daily Cron Trigger (wrangler.jsonc `triggers.crons`): deletes expired rows in bounded chunks and logs one line
 * with the run's rows written and each step's deleted count and done flag.
 */
async function dailyPurge(db: D1Database, now: Date): Promise<void> {
  try {
    console.log("purge", JSON.stringify(await purgeExpired(db, now)));
  } catch (err) {
    logError("purge_failed", err);
    throw err; // the invocation shows as failed; what is left is deleted by the next run
  }
}

export default {
  fetch: app.fetch,
  scheduled(controller, env, ctx) {
    ctx.waitUntil(dailyPurge(env.DB, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Bindings>;
